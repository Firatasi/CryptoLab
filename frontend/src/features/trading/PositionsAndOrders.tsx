import React, { useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Edit3, XCircle } from 'lucide-react';
import type { ClosedTradeItem, CommandStatusView, OpenOrderView, PositionView } from '@/shared/contracts/types';
import { isApiError } from '@/shared/api/apiErrors';
import { createIdempotencyKey } from '@/shared/api/idempotency';
import { queryKeys } from '@/shared/api/queryKeys';
import {
  compareDecimalStrings,
  parseOptionalPositiveDecimalInput,
  parsePositiveDecimalInput,
} from '@/shared/formatting/decimalParser';
import {
  formatMoney,
  formatPrice,
  formatQuantity,
  formatSignedMoney,
  formatTimestamp,
  pnlToneClass,
  type TimezonePreference,
} from '@/shared/formatting/formatters';
import { Badge, Button, QualityBadge, SideBadge } from '@/shared/ui/Primitives';
import { DecimalInput, FieldGroup } from '@/shared/ui/FormControls';
import { Modal } from '@/shared/ui/Modal';
import { EmptyState, ErrorBanner } from '@/shared/ui/Feedback';
import { cn } from '@/shared/ui/cn';
import { tradingApi } from './api';
import {
  type BracketInputMode,
  estimateSizingFromOpenPosition,
  formatFixedDecimal,
  parseFiniteDecimal,
  pnlUsdFromTriggerPrice,
  signedPnlUsdAtTriggerPrice,
  stepDecimals,
  stopLossPriceFromUsd,
  takeProfitPriceFromUsd,
  validateBracketPriceDirection,
  validateStopLossPriceAgainstLiquidation,
} from './orderBracketMath';

/**
 * F05.1 / F05.2 / F05.3 / F05.4:
 * - Pozisyon alanları doğrudan sunucudan (PositionView) gösterilir; tarayıcıda PnL/marjin hesabı yapılmaz.
 * - 202 kapanış isteği sonrasında pozisyon iyimser (optimistic) olarak gizlenmez; closeRequested
 *   veya EXIT_PENDING_DATA / LIQUIDATING durumu açıkça gösterilir.
 */
export function PositionsTable({
  sessionId,
  positions,
  timezone = 'Europe/Istanbul',
  onCloseSettled,
}: {
  sessionId: string;
  positions: PositionView[];
  timezone?: TimezonePreference;
  onCloseSettled?: (cmd: CommandStatusView) => void;
}) {
  const queryClient = useQueryClient();
  const [closingTargetSnap, setClosingTargetSnap] = useState<PositionView | null>(null);
  const [bracketTargetSnap, setBracketTargetSnap] = useState<PositionView | null>(null);
  const [closeMode, setCloseMode] = useState<'FULL' | 'PARTIAL'>('FULL');
  const [partialQty, setPartialQty] = useState('');
  const [slInput, setSlInput] = useState('');
  const [tpInput, setTpInput] = useState('');
  const [modalSlMode, setModalSlMode] = useState<BracketInputMode>('PRICE');
  const [modalTpMode, setModalTpMode] = useState<BracketInputMode>('PRICE');
  const [modalValidation, setModalValidation] = useState<string | null>(null);
  const [requestedIds, setRequestedIds] = useState<Record<string, boolean>>({});

  const closingTarget = useMemo(
    () =>
      closingTargetSnap
        ? positions.find((p) => p.positionId === closingTargetSnap.positionId) ?? closingTargetSnap
        : null,
    [closingTargetSnap, positions],
  );
  const bracketTarget = useMemo(
    () =>
      bracketTargetSnap
        ? positions.find((p) => p.positionId === bracketTargetSnap.positionId) ?? bracketTargetSnap
        : null,
    [bracketTargetSnap, positions],
  );

  const invalidateSessionViews = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.trading.positions(sessionId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.trading.openOrders(sessionId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.trading.closedTrades(sessionId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.detail(sessionId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all });
    void queryClient.invalidateQueries({ queryKey: queryKeys.account.summary(sessionId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.account.tradesRoot });
  };

  const closeMutation = useMutation({
    mutationFn: (params: {
      positionId: string;
      expectedVersion: number;
      closeQuantity: string | null;
    }) =>
      tradingApi.closePosition(
        params.positionId,
        {
          expectedVersion: params.expectedVersion,
          closeQuantity: params.closeQuantity,
        },
        createIdempotencyKey()
      ),
    onSuccess: (resp, vars) => {
      const isPartialReq = Boolean(vars.closeQuantity);
      if (!isPartialReq) {
        setRequestedIds((prev) => ({ ...prev, [vars.positionId]: true }));
      }
      setClosingTargetSnap(null);
      invalidateSessionViews();
      if (resp?.commandId) {
        void tradingApi
          .getCommandStatus(resp.commandId)
          .then((cmd) => {
            const isTerminalFailure =
              cmd.status === 'REJECTED' || cmd.status === 'CANCELLED' || cmd.status === 'EXPIRED';
            if (isTerminalFailure || cmd.partial) {
              setRequestedIds((prev) => {
                if (!prev[vars.positionId]) return prev;
                const next = { ...prev };
                delete next[vars.positionId];
                return next;
              });
            }
            if (cmd.status === 'FILLED') {
              invalidateSessionViews();
              onCloseSettled?.(cmd);
            }
          })
          .catch(() => {
            // Komut sorgusu ağ/geçici hata verirse kilit durumunu bırakma
            setRequestedIds((prev) => {
              if (!prev[vars.positionId]) return prev;
              const next = { ...prev };
              delete next[vars.positionId];
              return next;
            });
          });
      }
    },
    onError: (err) => {
      if (isApiError(err) && err.code === 'VERSION_CONFLICT') {
        invalidateSessionViews();
      }
    },
  });

  const bracketMutation = useMutation({
    mutationFn: (params: {
      positionId: string;
      expectedVersion: number;
      stopLoss: string | null;
      takeProfit: string | null;
    }) =>
      tradingApi.updateBrackets(
        params.positionId,
        {
          expectedVersion: params.expectedVersion,
          stopLoss: params.stopLoss,
          takeProfit: params.takeProfit,
        },
        createIdempotencyKey()
      ),
    onSuccess: () => {
      setBracketTargetSnap(null);
      invalidateSessionViews();
    },
    onError: (err) => {
      if (isApiError(err) && err.code === 'VERSION_CONFLICT') {
        invalidateSessionViews();
      }
    },
  });

  const handleOpenCloseModal = (pos: PositionView) => {
    setClosingTargetSnap(pos);
    setCloseMode('FULL');
    setPartialQty('');
    setModalValidation(null);
    closeMutation.reset();
  };

  const handleOpenBracketModal = (pos: PositionView) => {
    setBracketTargetSnap(pos);
    setSlInput(pos.stopLoss ?? '');
    setTpInput(pos.takeProfit ?? '');
    setModalSlMode('PRICE');
    setModalTpMode('PRICE');
    setModalValidation(null);
    bracketMutation.reset();
  };

  const bracketSizing = useMemo(() => {
    if (!bracketTarget) return null;
    return estimateSizingFromOpenPosition({
      side: bracketTarget.side,
      quantity: parseFiniteDecimal(bracketTarget.quantity),
      entryPrice: parseFiniteDecimal(bracketTarget.entryPrice),
      margin: parseFiniteDecimal(bracketTarget.isolatedMargin),
    });
  }, [bracketTarget]);

  const bracketMarketReference = useMemo(() => {
    if (!bracketTarget) return null;
    return (
      parseFiniteDecimal(bracketTarget.markPrice) ??
      parseFiniteDecimal(bracketTarget.entryPrice)
    );
  }, [bracketTarget]);

  const resolvedModalSl = useMemo(() => {
    if (!bracketTarget || !slInput.trim()) {
      return {
        priceStr: null as string | null,
        usdEstimate: null as number | null,
        signedPnlUsd: null as number | null,
        error: null as string | null,
      };
    }
    if (modalSlMode === 'USDT') {
      const parsedUsd = parsePositiveDecimalInput(slInput, 2);
      if (!parsedUsd.valid) {
        return {
          priceStr: null,
          usdEstimate: null,
          signedPnlUsd: null,
          error: `Zarar tutarı: ${parsedUsd.message}`,
        };
      }
      if (!bracketSizing) {
        return {
          priceStr: null,
          usdEstimate: null,
          signedPnlUsd: null,
          error: 'Pozisyon büyüklüğü hesaplanamadı.',
        };
      }
      const conv = stopLossPriceFromUsd(bracketTarget.side, bracketSizing, Number(parsedUsd.normalized));
      if (conv.error || conv.price === null) {
        return {
          priceStr: null,
          usdEstimate: Number(parsedUsd.normalized),
          signedPnlUsd: -Number(parsedUsd.normalized),
          error: conv.error,
        };
      }
      const dirErr = validateBracketPriceDirection({
        side: bracketTarget.side,
        kind: 'SL',
        referencePrice: bracketMarketReference,
        triggerPrice: conv.price,
      });
      if (dirErr) {
        return {
          priceStr: null,
          usdEstimate: Number(parsedUsd.normalized),
          signedPnlUsd: -Number(parsedUsd.normalized),
          error: dirErr,
        };
      }
      return {
        priceStr: formatFixedDecimal(conv.price, stepDecimals(bracketSizing.tickSize)),
        usdEstimate: Number(parsedUsd.normalized),
        signedPnlUsd: -Number(parsedUsd.normalized),
        error: null,
      };
    }
    const parsedPrice = parsePositiveDecimalInput(slInput, 8);
    if (!parsedPrice.valid) {
      return {
        priceStr: null,
        usdEstimate: null,
        signedPnlUsd: null,
        error: `Stop-Loss: ${parsedPrice.message}`,
      };
    }
    const numPrice = Number(parsedPrice.normalized);
    const dirErr = validateBracketPriceDirection({
      side: bracketTarget.side,
      kind: 'SL',
      referencePrice: bracketMarketReference,
      triggerPrice: numPrice,
    });
    const liqErr = dirErr ?? validateStopLossPriceAgainstLiquidation(bracketTarget.side, bracketSizing, numPrice);
    const signedPnl = bracketSizing
      ? signedPnlUsdAtTriggerPrice(bracketTarget.side, bracketSizing.entryPrice, bracketSizing.quantity, numPrice)
      : null;
    return {
      priceStr: parsedPrice.normalized,
      usdEstimate: bracketSizing ? pnlUsdFromTriggerPrice(bracketTarget.side, bracketSizing, numPrice, 'SL') : null,
      signedPnlUsd: signedPnl,
      error: liqErr,
    };
  }, [bracketMarketReference, bracketSizing, bracketTarget, modalSlMode, slInput]);

  const resolvedModalTp = useMemo(() => {
    if (!bracketTarget || !tpInput.trim()) {
      return { priceStr: null as string | null, usdEstimate: null as number | null, error: null as string | null };
    }
    if (modalTpMode === 'USDT') {
      const parsedUsd = parsePositiveDecimalInput(tpInput, 2);
      if (!parsedUsd.valid) {
        return { priceStr: null, usdEstimate: null, error: `Kâr hedefi: ${parsedUsd.message}` };
      }
      if (!bracketSizing) {
        return { priceStr: null, usdEstimate: null, error: 'Pozisyon büyüklüğü hesaplanamadı.' };
      }
      const conv = takeProfitPriceFromUsd(bracketTarget.side, bracketSizing, Number(parsedUsd.normalized));
      if (conv.error || conv.price === null) {
        return { priceStr: null, usdEstimate: Number(parsedUsd.normalized), error: conv.error };
      }
      const dirErr = validateBracketPriceDirection({
        side: bracketTarget.side,
        kind: 'TP',
        referencePrice: bracketMarketReference,
        triggerPrice: conv.price,
      });
      if (dirErr) {
        return { priceStr: null, usdEstimate: Number(parsedUsd.normalized), error: dirErr };
      }
      return {
        priceStr: formatFixedDecimal(conv.price, stepDecimals(bracketSizing.tickSize)),
        usdEstimate: Number(parsedUsd.normalized),
        error: null,
      };
    }
    const parsedPrice = parsePositiveDecimalInput(tpInput, 8);
    if (!parsedPrice.valid) {
      return { priceStr: null, usdEstimate: null, error: `Take-Profit: ${parsedPrice.message}` };
    }
    const numPrice = Number(parsedPrice.normalized);
    const dirErr = validateBracketPriceDirection({
      side: bracketTarget.side,
      kind: 'TP',
      referencePrice: bracketMarketReference,
      triggerPrice: numPrice,
    });
    return {
      priceStr: parsedPrice.normalized,
      usdEstimate: bracketSizing
        ? pnlUsdFromTriggerPrice(bracketTarget.side, bracketSizing, numPrice, 'TP')
        : null,
      error: dirErr,
    };
  }, [bracketMarketReference, bracketSizing, bracketTarget, modalTpMode, tpInput]);

  const switchModalSlMode = (nextMode: BracketInputMode) => {
    if (nextMode === modalSlMode) return;
    if (bracketTarget && slInput.trim()) {
      if (nextMode === 'USDT') {
        const usd =
          bracketSizing && resolvedModalSl.priceStr
            ? pnlUsdFromTriggerPrice(bracketTarget.side, bracketSizing, Number(resolvedModalSl.priceStr), 'SL')
            : null;
        setSlInput(usd !== null ? formatFixedDecimal(usd, 2) : '');
      } else {
        setSlInput(resolvedModalSl.priceStr ?? '');
      }
    }
    setModalSlMode(nextMode);
    setModalValidation(null);
  };

  const switchModalTpMode = (nextMode: BracketInputMode) => {
    if (nextMode === modalTpMode) return;
    if (bracketTarget && tpInput.trim()) {
      if (nextMode === 'USDT') {
        const usd =
          bracketSizing && resolvedModalTp.priceStr
            ? pnlUsdFromTriggerPrice(bracketTarget.side, bracketSizing, Number(resolvedModalTp.priceStr), 'TP')
            : null;
        setTpInput(usd !== null ? formatFixedDecimal(usd, 2) : '');
      } else {
        setTpInput(resolvedModalTp.priceStr ?? '');
      }
    }
    setModalTpMode(nextMode);
    setModalValidation(null);
  };

  const submitClose = (e: React.FormEvent) => {
    e.preventDefault();
    if (!closingTarget) return;

    let closeQuantity: string | null = null;
    if (closeMode === 'PARTIAL') {
      const parsed = parsePositiveDecimalInput(partialQty, 8);
      if (!parsed.valid) {
        setModalValidation(`Kapatılacak miktar: ${parsed.message}`);
        return;
      }
      if (compareDecimalStrings(parsed.normalized, closingTarget.quantity) > 0) {
        setModalValidation(`Kapatılacak miktar açık pozisyon miktarından (${closingTarget.quantity}) büyük olamaz.`);
        return;
      }
      closeQuantity = compareDecimalStrings(parsed.normalized, closingTarget.quantity) === 0
        ? null
        : parsed.normalized;
    }

    setModalValidation(null);
    closeMutation.mutate({
      positionId: closingTarget.positionId,
      expectedVersion: closingTarget.version,
      closeQuantity,
    });
  };

  const submitBrackets = (e: React.FormEvent) => {
    e.preventDefault();
    if (!bracketTarget) return;

    if (resolvedModalSl.error) {
      setModalValidation(resolvedModalSl.error);
      return;
    }
    if (resolvedModalTp.error) {
      setModalValidation(resolvedModalTp.error);
      return;
    }

    const parsedSl = parseOptionalPositiveDecimalInput(resolvedModalSl.priceStr ?? '', 8);
    if (!parsedSl.valid) {
      setModalValidation(`Stop-Loss: ${parsedSl.message}`);
      return;
    }
    const parsedTp = parseOptionalPositiveDecimalInput(resolvedModalTp.priceStr ?? '', 8);
    if (!parsedTp.valid) {
      setModalValidation(`Take-Profit: ${parsedTp.message}`);
      return;
    }

    setModalValidation(null);
    bracketMutation.mutate({
      positionId: bracketTarget.positionId,
      expectedVersion: bracketTarget.version,
      stopLoss: parsedSl.normalized,
      takeProfit: parsedTp.normalized,
    });
  };

  if (positions.length === 0) {
    return (
      <EmptyState
        title="Açık pozisyon bulunmuyor"
        description="Emir formundan sunucu önizlemesi alıp onayladığınızda açılan pozisyonlar burada gerçek zamanlı izlenir."
      />
    );
  }

  return (
    <>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="border-b border-[#e5e5e5] text-[11px] font-medium text-[#737373]">
              <th className="px-2.5 py-2">Sözleşme</th>
              <th className="px-2.5 py-2 text-right">Miktar</th>
              <th className="px-2.5 py-2 text-right">Giriş / Mark</th>
              <th className="px-2.5 py-2 text-right">Marjin</th>
              <th className="px-2.5 py-2 text-right">Anlık PnL</th>
              <th className="px-2.5 py-2 text-right">Tasfiye / SL-TP</th>
              <th className="px-2.5 py-2 text-right">İşlem</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#e5e5e5] font-mono tabular-nums">
            {positions.map((pos) => {
              const isClosePending =
                pos.closeRequested ||
                Boolean(requestedIds[pos.positionId]) ||
                pos.status === 'CLOSE_REQUESTED';

              return (
                <tr
                  key={pos.positionId}
                  data-testid={`position-row-${pos.positionId}`}
                  className="hover:bg-[#f5f5f5]"
                >
                  <td className="px-2.5 py-2.5">
                    <div className="flex items-center gap-1.5">
                      <span className="font-bold text-[#0a0a0a]">{pos.symbol}</span>
                      <SideBadge side={pos.side} />
                      <span className="text-[10px] text-[#737373]">
                        {pos.leverage}x · v{pos.version}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1 font-sans">
                      <PositionLifecycleBadge status={pos.status} closeRequested={isClosePending} />
                      {pos.dataQuality !== 'FRESH' && <QualityBadge quality={pos.dataQuality} />}
                    </div>
                  </td>

                  <td className="px-2.5 py-2.5 text-right font-semibold text-[#0a0a0a]">
                    {formatQuantity(pos.quantity)}
                  </td>

                  <td className="px-2.5 py-2.5 text-right">
                    <div className="text-[#0a0a0a]">{formatPrice(pos.entryPrice)}</div>
                    <div className="text-[11px] font-semibold text-[#525252]">
                      {formatPrice(pos.markPrice)}
                    </div>
                  </td>

                  <td className="px-2.5 py-2.5 text-right">
                    <div className="text-[#0a0a0a]">{formatMoney(pos.isolatedMargin)}</div>
                    <div className="text-[10px] text-[#737373]">
                      Bakım: {formatMoney(pos.maintenanceMargin)}
                    </div>
                  </td>

                  <td
                    className={`px-2.5 py-2.5 text-right font-semibold ${pnlToneClass(
                      pos.unrealizedPnl
                    )}`}
                  >
                    {pos.dataQuality === 'UNAVAILABLE'
                      ? '—'
                      : formatSignedMoney(pos.unrealizedPnl)}
                  </td>

                  <td className="px-2.5 py-2.5 text-right text-[11px]">
                    <div className="font-semibold text-[#dc2626]">
                      Liq: {formatPrice(pos.estimatedLiquidationPrice)}
                    </div>
                    <div className="text-[#525252]">
                      {formatPrice(pos.stopLoss)} / {formatPrice(pos.takeProfit)}
                    </div>
                    {pos.deadlineAt && (
                      <div className="text-[10px] text-[#737373]">
                        Vade: {formatTimestamp(pos.deadlineAt, timezone)}
                      </div>
                    )}
                  </td>

                  <td className="px-2.5 py-2.5 text-right font-sans">
                    <div className="inline-flex items-center gap-1">
                      <Button
                        variant="secondary"
                        size="xs"
                        disabled={pos.status === 'LIQUIDATING' || pos.status === 'CLOSED'}
                        onClick={() => handleOpenBracketModal(pos)}
                        leftIcon={<Edit3 className="h-3 w-3" aria-hidden="true" />}
                      >
                        SL/TP
                      </Button>
                      <Button
                        variant="danger"
                        size="xs"
                        disabled={
                          isClosePending || pos.status === 'LIQUIDATING' || pos.status === 'CLOSED'
                        }
                        onClick={() => handleOpenCloseModal(pos)}
                      >
                        {isClosePending ? 'Bekleniyor' : 'Kapat'}
                      </Button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Tam / Kısmi Pozisyon Kapatma Modalı */}
      <Modal
        open={Boolean(closingTarget)}
        onClose={() => setClosingTargetSnap(null)}
        title={`Pozisyon Kapat · ${closingTarget?.symbol ?? ''} ${closingTarget ? `(${closingTarget.side})` : ''}`}
        description="Güncel pozisyon sürümü doğrulanarak kapatılır. İşlem onaylanana kadar pozisyon tabloda görüntülenmeye devam eder."
        footer={
          <>
            <Button variant="secondary" onClick={() => setClosingTargetSnap(null)}>
              Vazgeç
            </Button>
            <Button
              variant="danger"
              onClick={submitClose}
              loading={closeMutation.isPending}
            >
              Kapanış Komutu Gönder
            </Button>
          </>
        }
      >
        {closingTarget && (
          <form onSubmit={submitClose} className="space-y-4">
            {closeMutation.isError && (
              <ErrorBanner error={closeMutation.error} title="Kapanış komutu reddedildi" />
            )}
            {modalValidation && (
              <div role="alert" className="text-xs text-[#dc2626]">
                {modalValidation}
              </div>
            )}

            <div className="rounded-none border border-[#e5e5e5] bg-[#f5f5f5] p-3 font-mono text-xs text-[#0a0a0a] space-y-1">
              <div className="flex items-center gap-2 font-sans">
                <SideBadge side={closingTarget.side} />
                <span className="font-mono text-[#525252]">{closingTarget.leverage}x</span>
              </div>
              <div>Mevcut Miktar: {closingTarget.quantity}</div>
              <div>Giriş Fiyatı: {formatPrice(closingTarget.entryPrice)}</div>
            </div>

            <div className="grid grid-cols-2 gap-2" role="group" aria-label="Kapanış kapsamı">
              <Button
                type="button"
                variant={closeMode === 'FULL' ? 'primary' : 'secondary'}
                size="sm"
                onClick={() => setCloseMode('FULL')}
              >
                Tam Kapanış (%100)
              </Button>
              <Button
                type="button"
                variant={closeMode === 'PARTIAL' ? 'primary' : 'secondary'}
                size="sm"
                onClick={() => setCloseMode('PARTIAL')}
              >
                Kısmi Miktar Kapat
              </Button>
            </div>

            {closeMode === 'PARTIAL' && (
              <FieldGroup
                label="Kapatılacak Miktar (Azaltıcı Emir Miktarı)"
                hint={`Mevcut miktar: ${closingTarget.quantity} — kalan miktar sunucu tarafından hesaplanır.`}
                required
              >
                {(id) => (
                  <DecimalInput
                    id={id}
                    value={partialQty}
                    onChange={setPartialQty}
                    placeholder="Örn: 0,05"
                  />
                )}
              </FieldGroup>
            )}
          </form>
        )}
      </Modal>

      {/* SL / TP Bracket Düzenleme Modalı */}
      <Modal
        open={Boolean(bracketTarget)}
        onClose={() => setBracketTargetSnap(null)}
        title={`SL / TP Bracket Düzenle · ${bracketTarget?.symbol ?? ''} ${bracketTarget ? `(${bracketTarget.side})` : ''}`}
        description="Güncel pozisyon sürümü doğrulanarak zarar durdur ve kâr al seviyeleri güncellenir."
        footer={
          <>
            <Button variant="secondary" onClick={() => setBracketTargetSnap(null)}>
              Vazgeç
            </Button>
            <Button
              variant="primary"
              onClick={submitBrackets}
              loading={bracketMutation.isPending}
            >
              Bracket Güncelle
            </Button>
          </>
        }
      >
        {bracketTarget && (
          <form onSubmit={submitBrackets} className="space-y-4">
            {bracketMutation.isError && (
              <ErrorBanner error={bracketMutation.error} title="Bracket güncellenemedi" />
            )}
            {modalValidation && (
              <div role="alert" className="text-xs text-[#dc2626]">
                {modalValidation}
              </div>
            )}

            <div className="rounded-none border border-[#e5e5e5] bg-[#f5f5f5] p-3 font-mono text-xs text-[#0a0a0a] space-y-1">
              <div className="flex items-center gap-2 font-sans">
                <SideBadge side={bracketTarget.side} />
                <span className="font-mono text-[#525252]">{bracketTarget.leverage}x</span>
              </div>
              <div>Mevcut Miktar: {bracketTarget.quantity}</div>
              <div>Giriş Fiyatı: {formatPrice(bracketTarget.entryPrice)}</div>
            </div>

            <FieldGroup
              label="Yeni Stop-Loss (Boş bırakılırsa kaldırılır)"
              error={resolvedModalSl.error}
              hint={
                !resolvedModalSl.error
                  ? modalSlMode === 'USDT'
                    ? resolvedModalSl.priceStr
                      ? `Tetik: ~${formatPrice(resolvedModalSl.priceStr)} USDT${
                          bracketSizing?.maxSafeStopLossUsd !== null && bracketSizing?.maxSafeStopLossUsd !== undefined
                            ? ` · Maks. ${bracketSizing.maxSafeStopLossUsd.toLocaleString('tr-TR', { maximumFractionDigits: 2 })} USDT`
                            : ''
                        }`
                      : bracketSizing?.maxSafeStopLossUsd !== null && bracketSizing?.maxSafeStopLossUsd !== undefined
                        ? `Örn: 50 → 50 USDT zararda dur · Maks. ${bracketSizing.maxSafeStopLossUsd.toLocaleString('tr-TR', { maximumFractionDigits: 2 })} USDT`
                        : 'Zarar durdur tutarı (USDT)'
                    : resolvedModalSl.usdEstimate !== null
                      ? `Tahmini zarar: ~-${resolvedModalSl.usdEstimate.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDT`
                      : resolvedModalSl.signedPnlUsd !== null && resolvedModalSl.signedPnlUsd >= 0
                        ? `Tahmini kâr kilidi: ~+${resolvedModalSl.signedPnlUsd.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDT`
                        : undefined
                  : undefined
              }
              rightAddon={
                <div className="inline-flex border border-[#e5e5e5]" role="group" aria-label="Modal Stop-Loss modu">
                  <button
                    type="button"
                    onClick={() => switchModalSlMode('PRICE')}
                    className={cn(
                      'px-1.5 py-0.5 text-[10px] font-semibold',
                      modalSlMode === 'PRICE' ? 'bg-[#0a0a0a] text-white' : 'bg-[#f5f5f5] text-[#525252]'
                    )}
                  >
                    Fiyat
                  </button>
                  <button
                    type="button"
                    onClick={() => switchModalSlMode('USDT')}
                    className={cn(
                      'px-1.5 py-0.5 text-[10px] font-semibold',
                      modalSlMode === 'USDT' ? 'bg-[#0a0a0a] text-white' : 'bg-[#f5f5f5] text-[#525252]'
                    )}
                  >
                    USDT ($)
                  </button>
                </div>
              }
            >
              {(id) => (
                <DecimalInput
                  id={id}
                  value={slInput}
                  hasError={Boolean(resolvedModalSl.error)}
                  onChange={setSlInput}
                  suffix={modalSlMode === 'USDT' ? 'USDT' : undefined}
                  placeholder={
                    modalSlMode === 'USDT'
                      ? bracketSizing?.maxSafeStopLossUsd !== null &&
                        bracketSizing?.maxSafeStopLossUsd !== undefined
                        ? `Maks: ${formatFixedDecimal(bracketSizing.maxSafeStopLossUsd, 2)}`
                        : 'Örn: 50'
                      : 'Örn: 48500'
                  }
                />
              )}
            </FieldGroup>

            {resolvedModalSl.error &&
              /likid|tasfiye/i.test(resolvedModalSl.error) &&
              bracketSizing?.maxSafeStopLossUsd !== null &&
              bracketSizing?.maxSafeStopLossUsd !== undefined &&
              bracketSizing.maxSafeStopLossUsd > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-none border border-[#dc2626] bg-red-50 px-3 py-2 text-xs text-[#dc2626]">
                  <span className="font-medium">
                    Maks. güvenli SL:{' '}
                    {bracketSizing.maxSafeStopLossUsd.toLocaleString('tr-TR', {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    })}{' '}
                    USDT
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      const maxSafe = bracketSizing.maxSafeStopLossUsd!;
                      if (modalSlMode === 'USDT') {
                        setSlInput(formatFixedDecimal(maxSafe, 2));
                      } else if (bracketTarget) {
                        const conv = stopLossPriceFromUsd(bracketTarget.side, bracketSizing, maxSafe);
                        if (conv.price !== null) {
                          setSlInput(formatFixedDecimal(conv.price, stepDecimals(bracketSizing.tickSize)));
                        }
                      }
                      setModalValidation(null);
                    }}
                    className="shrink-0 rounded-none border border-[#dc2626] bg-white px-2 py-1 text-[11px] font-semibold text-[#dc2626] transition-colors hover:bg-[#dc2626] hover:text-white"
                  >
                    Maks. Sınırı Uygula (
                    {bracketSizing.maxSafeStopLossUsd.toLocaleString('tr-TR', {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    })}{' '}
                    USDT)
                  </button>
                </div>
              )}

            <FieldGroup
              label="Yeni Take-Profit (Boş bırakılırsa kaldırılır)"
              error={resolvedModalTp.error}
              hint={
                !resolvedModalTp.error
                  ? modalTpMode === 'USDT'
                    ? resolvedModalTp.priceStr
                      ? `Tetik: ~${formatPrice(resolvedModalTp.priceStr)} USDT kârda kapat`
                      : 'Örn: 10 → 10 USDT kârda kapat'
                    : resolvedModalTp.usdEstimate !== null
                      ? `Tahmini kâr: ~+${resolvedModalTp.usdEstimate.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDT`
                      : undefined
                  : undefined
              }
              rightAddon={
                <div className="inline-flex border border-[#e5e5e5]" role="group" aria-label="Modal Take-Profit modu">
                  <button
                    type="button"
                    onClick={() => switchModalTpMode('PRICE')}
                    className={cn(
                      'px-1.5 py-0.5 text-[10px] font-semibold',
                      modalTpMode === 'PRICE' ? 'bg-[#0a0a0a] text-white' : 'bg-[#f5f5f5] text-[#525252]'
                    )}
                  >
                    Fiyat
                  </button>
                  <button
                    type="button"
                    onClick={() => switchModalTpMode('USDT')}
                    className={cn(
                      'px-1.5 py-0.5 text-[10px] font-semibold',
                      modalTpMode === 'USDT' ? 'bg-[#0a0a0a] text-white' : 'bg-[#f5f5f5] text-[#525252]'
                    )}
                  >
                    USDT ($)
                  </button>
                </div>
              }
            >
              {(id) => (
                <DecimalInput
                  id={id}
                  value={tpInput}
                  hasError={Boolean(resolvedModalTp.error)}
                  onChange={setTpInput}
                  suffix={modalTpMode === 'USDT' ? 'USDT' : undefined}
                  placeholder={modalTpMode === 'USDT' ? 'Örn: 10' : 'Örn: 53000'}
                />
              )}
            </FieldGroup>
          </form>
        )}
      </Modal>
    </>
  );
}

function PositionLifecycleBadge({
  status,
  closeRequested,
}: {
  status: string;
  closeRequested: boolean;
}) {
  if (status === 'LIQUIDATING') {
    return (
      <Badge tone="danger">
        <AlertTriangle className="h-3 w-3" aria-hidden="true" /> LIQUIDATING (Tasfiye Sürecinde)
      </Badge>
    );
  }
  if (status === 'EXIT_PENDING_DATA') {
    return (
      <Badge tone="wait">
        <AlertTriangle className="h-3 w-3" aria-hidden="true" /> EXIT_PENDING_DATA (Taze Mark Bekleniyor)
      </Badge>
    );
  }
  if (closeRequested) {
    return <Badge tone="accent">◌ Kapanış İsteği İletildi (202)</Badge>;
  }
  return <Badge tone="success">● AÇIK (OPEN)</Badge>;
}

/**
 * F05.5: Açık LIMIT emirlerinin iptali pozisyon kapatmadan ayrı bir tablodur.
 */
export function OpenOrdersTable({
  sessionId,
  orders,
  timezone = 'Europe/Istanbul',
}: {
  sessionId: string;
  orders: OpenOrderView[];
  timezone?: TimezonePreference;
}) {
  const queryClient = useQueryClient();

  const cancelMutation = useMutation({
    mutationFn: (order: OpenOrderView) =>
      tradingApi.cancelOrder(order.orderId, order.version, createIdempotencyKey()),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.trading.openOrders(sessionId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.detail(sessionId) });
    },
  });

  if (orders.length === 0) {
    return (
      <EmptyState
        title="Bekleyen açık limit emir yok"
        description="Henüz eşleşmemiş LIMIT emirleriniz burada listelenir ve pozisyon kapatmadan bağımsız olarak iptal edilebilir."
      />
    );
  }

  return (
    <div className="space-y-2">
      {cancelMutation.isError && (
        <ErrorBanner error={cancelMutation.error} title="Limit emir iptal edilemedi" />
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="border-b border-[#e5e5e5] text-[11px] font-medium text-[#737373]">
              <th className="px-3 py-2.5">Sözleşme / Yön</th>
              <th className="px-3 py-2.5 text-right">Miktar</th>
              <th className="px-3 py-2.5 text-right">Limit Fiyatı</th>
              <th className="px-3 py-2.5 text-right">Ayrılan Marjin</th>
              <th className="px-3 py-2.5 text-right">Oluşturulma</th>
              <th className="px-3 py-2.5 text-right">İptal</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#e5e5e5] font-mono tabular-nums">
            {orders.map((ord) => (
              <tr key={ord.orderId} className="hover:bg-[#f5f5f5]">
                <td className="px-3 py-2.5">
                  <div className="flex items-center gap-1.5">
                    <span className="font-bold text-[#0a0a0a]">{ord.symbol}</span>
                    <SideBadge side={ord.side} />
                    <Badge tone="neutral">{ord.orderType}</Badge>
                  </div>
                </td>
                <td className="px-3 py-2.5 text-right text-[#0a0a0a]">
                  {formatQuantity(ord.quantity)}
                </td>
                <td className="px-3 py-2.5 text-right font-semibold text-[#0a0a0a]">
                  {formatPrice(ord.limitPrice)}
                </td>
                <td className="px-3 py-2.5 text-right text-[#0a0a0a]">
                  {formatMoney(ord.marginReserved)} ({ord.leverage}x)
                </td>
                <td className="px-3 py-2.5 text-right text-[#737373]">
                  {formatTimestamp(ord.createdAt, timezone)}
                </td>
                <td className="px-3 py-2.5 text-right font-sans">
                  <Button
                    variant="secondary"
                    size="xs"
                    loading={cancelMutation.isPending}
                    onClick={() => cancelMutation.mutate(ord)}
                    leftIcon={<XCircle className="h-3.5 w-3.5 text-[#dc2626]" aria-hidden="true" />}
                  >
                    Limit Emri İptal Et
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function formatHorizonDurationLabel(horizonSeconds?: number | null): string | null {
  if (!horizonSeconds || horizonSeconds <= 0) return null;
  if (horizonSeconds === 60) return '1dk';
  if (horizonSeconds === 900) return '15dk';
  if (horizonSeconds === 3600) return '1s';
  if (horizonSeconds === 14400) return '4s';
  if (horizonSeconds === 86400) return '1G';
  if (horizonSeconds === 604800) return '1H';
  if (horizonSeconds < 3600) return `${Math.round(horizonSeconds / 60)}dk`;
  if (horizonSeconds < 86400) return `${Math.round(horizonSeconds / 3600)}s`;
  return `${Math.round(horizonSeconds / 86400)}G`;
}

export function formatExitReasonLabel(exitReason?: string | null, earlyClosed?: boolean): string {
  if (earlyClosed) return 'Erken Kapanış';
  switch (exitReason) {
    case 'MANUAL_CLOSE':
      return 'Manuel Kapanış';
    case 'PARTIAL_CLOSE':
      return 'Kısmi Kapanış';
    case 'CLOSE_ALL':
      return 'Toplu Kapanış';
    case 'TAKE_PROFIT':
      return 'Kâr Al (TP)';
    case 'DEADLINE_TAKE_PROFIT':
      return 'Vade Kâr Kilidi';
    case 'STOP_LOSS':
      return 'Zarar Durdur (SL)';
    case 'LIQUIDATED':
      return 'Likidasyon';
    default:
      return exitReason || 'Kapandı';
  }
}

export function ClosedTradesTable({
  trades,
  currency = 'USDT',
  timezone = 'Europe/Istanbul',
}: {
  trades: ClosedTradeItem[];
  currency?: string;
  timezone?: TimezonePreference;
}) {
  if (trades.length === 0) {
    return (
      <EmptyState
        title="Henüz kapanmış işlem yok"
        description="Tam veya kısmi olarak kapattığınız pozisyonlar gerçekleşen brüt/net kâr-zarar ve komisyon detayıyla anında burada listelenir."
      />
    );
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-xs">
        <thead>
          <tr className="border-b border-[#e5e5e5] text-[11px] font-medium text-[#737373]">
            <th className="px-2.5 py-2">Kapanış Zamanı</th>
            <th className="px-2.5 py-2">Sözleşme</th>
            <th className="px-2.5 py-2 text-right">Miktar</th>
            <th className="px-2.5 py-2 text-right">Giriş / Çıkış</th>
            <th className="px-2.5 py-2">Kapanış Nedeni</th>
            <th className="px-2.5 py-2 text-right">Brüt PnL</th>
            <th className="px-2.5 py-2 text-right">Ücret</th>
            <th className="px-2.5 py-2 text-right">Net PnL</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[#e5e5e5] font-mono tabular-nums">
          {trades.map((trade) => {
            const horizonLabel = formatHorizonDurationLabel(trade.horizonSeconds);
            const reasonLabel = formatExitReasonLabel(trade.exitReason, trade.earlyClosed);
            const isLiquidated = trade.status === 'LIQUIDATED';
            const isPartial = trade.status === 'PARTIAL_CLOSED';
            return (
              <tr key={trade.id} className="hover:bg-[#f5f5f5]">
                <td className="px-2.5 py-2 text-[11px] text-[#525252]">
                  <div>{formatTimestamp(trade.closedAt ?? trade.openedAt, timezone)}</div>
                  <div className="text-[10px] text-[#737373]">
                    Açılış: {formatTimestamp(trade.openedAt, timezone)}
                  </div>
                </td>
                <td className="px-2.5 py-2">
                  <div className="flex items-center gap-1.5">
                    <span className="font-bold text-[#0a0a0a]">{trade.symbol}</span>
                    <SideBadge side={trade.side} />
                  </div>
                </td>
                <td className="px-2.5 py-2 text-right text-[#0a0a0a]">
                  {formatQuantity(trade.quantity)}
                </td>
                <td className="px-2.5 py-2 text-right">
                  <div className="text-[#0a0a0a]">{formatPrice(trade.entryPrice)}</div>
                  <div className="text-[11px] font-semibold text-[#525252]">
                    {trade.closePrice ? formatPrice(trade.closePrice) : '—'}
                  </div>
                </td>
                <td className="px-2.5 py-2 font-sans">
                  <div className="flex flex-wrap items-center gap-1">
                    <Badge tone={isLiquidated ? 'danger' : isPartial ? 'wait' : 'neutral'}>
                      {reasonLabel}
                    </Badge>
                    {horizonLabel && (
                      <span className="text-[10px] text-[#737373]">Vade: {horizonLabel}</span>
                    )}
                  </div>
                </td>
                <td className={`px-2.5 py-2 text-right ${pnlToneClass(trade.realizedPnl)}`}>
                  {formatSignedMoney(trade.realizedPnl, currency)}
                </td>
                <td className="px-2.5 py-2 text-right text-[#525252]">
                  −{formatMoney(trade.totalFees, currency)}
                </td>
                <td className={`px-2.5 py-2 text-right font-semibold ${pnlToneClass(trade.netRealizedPnl)}`}>
                  {formatSignedMoney(trade.netRealizedPnl, currency)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
