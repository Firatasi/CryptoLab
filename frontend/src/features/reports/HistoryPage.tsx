import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import type { ClosedTradeItem } from '@/shared/contracts/types';
import { getAccountSummary, getTradeHistory } from './api';
import { sessionsApi } from '@/features/sessions/api';
import { tradingApi } from '@/features/trading/api';
import {
  formatExitReasonLabel,
  formatHorizonDurationLabel,
} from '@/features/trading/PositionsAndOrders';
import { useAuth } from '@/features/auth/AuthContext';
import { queryKeys } from '@/shared/api/queryKeys';
import {
  formatMoney,
  formatPrice,
  formatQuantity,
  formatSignedMoney,
  formatTimestamp,
  pnlToneClass,
} from '@/shared/formatting/formatters';
import {
  Badge,
  Button,
  Card,
  CardHeader,
  SideBadge,
} from '@/shared/ui/Primitives';
import { FieldGroup, SelectInput, TextInput } from '@/shared/ui/FormControls';
import { ErrorBanner } from '@/shared/ui/Feedback';

const FALLBACK_SESSION_UUID = '00000000-0000-4000-8000-000000000001';

interface UnifiedTradeRow {
  rowKey: string;
  positionId: string;
  sessionId: string;
  instrumentId: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  status: string;
  openedAt: string;
  closedAt: string | null;
  realizedPnl: string;
  totalFees: string;
  signedFunding: string;
  liquidationFees: string;
  netRealizedPnl: string;
  quantity?: string;
  entryPrice?: string;
  closePrice?: string | null;
  horizonSeconds?: number | null;
  exitReason?: string | null;
  earlyClosed?: boolean;
}

export function HistoryPage() {
  const { sessionId = '' } = useParams<{ sessionId: string }>();
  const navigate = useNavigate();
  const { timezone } = useAuth();

  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const currentCursor = cursorStack[cursorStack.length - 1] ?? null;

  const [symbolFilter, setSymbolFilter] = useState('');
  const [sideFilter, setSideFilter] = useState<'ALL' | 'LONG' | 'SHORT'>('ALL');
  const [statusFilter, setStatusFilter] = useState<'CLOSED_ONLY' | 'ALL' | 'LIQUIDATED' | 'PARTIAL_CLOSED'>('CLOSED_ONLY');

  const sessionsListQuery = useQuery({
    queryKey: queryKeys.sessions.all,
    queryFn: ({ signal }) => sessionsApi.list(signal),
    staleTime: 15_000,
  });

  useEffect(() => {
    if (sessionId !== FALLBACK_SESSION_UUID) return;
    const list = sessionsListQuery.data?.items ?? [];
    const target = list.find((s) => s.status === 'RUNNING') ?? list[0];
    if (target?.id && target.id !== sessionId) {
      navigate(`/history/${encodeURIComponent(target.id)}`, { replace: true });
    }
  }, [navigate, sessionId, sessionsListQuery.data]);

  // Oturum veya filtre değiştiğinde cursor yığınını sıfırla (CURSOR_SCOPE_MISMATCH önlemi)
  useEffect(() => {
    setCursorStack([]);
  }, [sessionId, symbolFilter, sideFilter, statusFilter]);

  const historyQuery = useQuery({
    queryKey: queryKeys.account.trades(sessionId, currentCursor, 25),
    queryFn: ({ signal }) =>
      getTradeHistory({
        sessionId,
        cursor: currentCursor,
        limit: 25,
        signal,
      }),
    enabled: Boolean(sessionId),
    refetchOnMount: 'always',
    refetchInterval: 8_000,
  });

  const closedTradesQuery = useQuery({
    queryKey: queryKeys.trading.closedTrades(sessionId),
    queryFn: ({ signal }) =>
      tradingApi.listClosedTrades({
        sessionId,
        limit: 100,
        signal,
      }),
    enabled: Boolean(sessionId),
    refetchOnMount: 'always',
    refetchInterval: 5_000,
  });

  const summaryQuery = useQuery({
    queryKey: queryKeys.account.summary(sessionId),
    queryFn: ({ signal }) => getAccountSummary(sessionId, signal),
    enabled: Boolean(sessionId),
    refetchInterval: (query) => (query.state.data?.coverage === 'BUILDING' ? 2_000 : 8_000),
  });

  const data = historyQuery.data;
  const closedDirect = closedTradesQuery.data;
  const currency = closedDirect?.currency ?? data?.currency ?? summaryQuery.data?.currency ?? 'USDT';

  const unifiedRows = useMemo<UnifiedTradeRow[]>(() => {
    const directItems: ClosedTradeItem[] = closedDirect?.items ?? [];
    const directByPosId = new Map<string, ClosedTradeItem>();
    for (const d of directItems) {
      if (d.status !== 'PARTIAL_CLOSED' && !directByPosId.has(d.positionId)) {
        directByPosId.set(d.positionId, d);
      }
    }

    const reportItems = data?.items ?? [];
    const rows: UnifiedTradeRow[] = [];
    const seenKeys = new Set<string>();

    if (cursorStack.length === 0 && directItems.length > 0) {
      for (const d of directItems) {
        const key = d.id || `${d.positionId}:${d.status}:${d.closedAt ?? ''}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        rows.push({
          rowKey: key,
          positionId: d.positionId,
          sessionId: d.sessionId,
          instrumentId: d.instrumentId,
          symbol: d.symbol,
          side: d.side,
          status: d.status,
          openedAt: d.openedAt,
          closedAt: d.closedAt,
          realizedPnl: d.realizedPnl,
          totalFees: d.totalFees,
          signedFunding: d.signedFunding,
          liquidationFees: d.liquidationFees,
          netRealizedPnl: d.netRealizedPnl,
          quantity: d.quantity,
          entryPrice: d.entryPrice,
          closePrice: d.closePrice,
          horizonSeconds: d.horizonSeconds,
          exitReason: d.exitReason,
          earlyClosed: d.earlyClosed,
        });
      }
    }

    const directFullIds = new Set(
      directItems.filter((d) => d.status !== 'PARTIAL_CLOSED').map((d) => d.positionId),
    );
    const hasPartialForPos = new Set(
      directItems.filter((d) => d.status === 'PARTIAL_CLOSED').map((d) => d.positionId),
    );

    for (const r of reportItems) {
      if (cursorStack.length === 0 && directFullIds.has(r.positionId)) {
        continue;
      }
      if (cursorStack.length === 0 && r.status === 'OPEN' && hasPartialForPos.has(r.positionId)) {
        continue;
      }
      const match = directByPosId.get(r.positionId);
      const key = `rep:${r.positionId}:${r.status}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      rows.push({
        rowKey: key,
        positionId: r.positionId,
        sessionId: r.sessionId,
        instrumentId: r.instrumentId,
        symbol: r.symbol,
        side: r.side,
        status: r.status,
        openedAt: r.openedAt,
        closedAt: r.closedAt,
        realizedPnl: r.realizedPnl,
        totalFees: r.totalFees,
        signedFunding: r.signedFunding,
        liquidationFees: r.liquidationFees,
        netRealizedPnl: r.netRealizedPnl,
        quantity: match?.quantity,
        entryPrice: match?.entryPrice,
        closePrice: match?.closePrice,
        horizonSeconds: match?.horizonSeconds,
        exitReason: match?.exitReason,
        earlyClosed: match?.earlyClosed,
      });
    }

    rows.sort((a, b) => {
      const ta = new Date(a.closedAt ?? a.openedAt).getTime();
      const tb = new Date(b.closedAt ?? b.openedAt).getTime();
      if (tb !== ta) return tb - ta;
      return b.rowKey.localeCompare(a.rowKey);
    });
    return rows;
  }, [closedDirect?.items, cursorStack.length, data?.items]);

  const filteredItems = useMemo(() => {
    const q = symbolFilter.trim().toLowerCase();
    return unifiedRows.filter((item) => {
      if (statusFilter === 'CLOSED_ONLY' && item.status === 'OPEN') {
        return false;
      }
      if (statusFilter === 'LIQUIDATED' && item.status !== 'LIQUIDATED') {
        return false;
      }
      if (statusFilter === 'PARTIAL_CLOSED' && item.status !== 'PARTIAL_CLOSED') {
        return false;
      }
      if (
        q &&
        !item.symbol.toLowerCase().includes(q) &&
        !item.instrumentId.toLowerCase().includes(q)
      ) {
        return false;
      }
      if (sideFilter !== 'ALL' && item.side !== sideFilter) {
        return false;
      }
      return true;
    });
  }, [sideFilter, statusFilter, symbolFilter, unifiedRows]);

  const directSummary = closedDirect?.summary;
  const repSummary = summaryQuery.data;
  const showSummaryStrip =
    (directSummary && directSummary.closedCount > 0) ||
    (repSummary && repSummary.coverage === 'READY' && (repSummary.closedTradeCount ?? 0) > 0);
  const kpiClosedCount = directSummary && directSummary.closedCount > 0
    ? directSummary.closedCount
    : (repSummary?.closedTradeCount ?? 0);
  const kpiGrossPnl = directSummary && directSummary.closedCount > 0
    ? directSummary.realizedPnl
    : (repSummary?.realizedPnl ?? '0');
  const kpiFees = directSummary && directSummary.closedCount > 0
    ? directSummary.totalFees
    : (repSummary?.totalFees ?? '0');
  const kpiFunding = directSummary && directSummary.closedCount > 0
    ? directSummary.signedFunding
    : (repSummary?.signedFunding ?? '0');
  const kpiNetPnl = directSummary && directSummary.closedCount > 0
    ? directSummary.netRealizedPnl
    : (repSummary?.netRealizedPnl ?? '0');
  const winRateText =
    directSummary && directSummary.closedCount > 0
      ? `%${Math.round((directSummary.winCount / directSummary.closedCount) * 100)} (${directSummary.winCount}K / ${directSummary.lossCount}Z)`
      : '—';

  const ownedSessions = sessionsListQuery.data?.items ?? [];

  const handleRefreshAll = () => {
    void historyQuery.refetch();
    void closedTradesQuery.refetch();
    void summaryQuery.refetch();
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-none border border-[#e5e5e5] bg-white px-4 py-3">
        <div>
          <h1 className="text-lg font-bold tracking-tight text-[#0a0a0a]">
            İşlem Geçmişi (Trade History)
          </h1>
          <p className="text-xs text-[#737373]">
            Erken kapanışlar, kısmi kapanışlar ve vade/SL/TP çıkışları dahil gerçekleşen kâr-zarar,
            giriş-çıkış fiyatları, ücretler ve fonlama kayıtları (en son kapanan üstte).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {ownedSessions.length > 1 && (
            <select
              aria-label="Sanal cüzdan seç"
              value={sessionId}
              onChange={(e) => {
                if (e.target.value) {
                  navigate(`/history/${encodeURIComponent(e.target.value)}`);
                }
              }}
              className="rounded-none border border-[#d4d4d4] bg-white px-2.5 py-1.5 text-xs text-[#0a0a0a]"
            >
              {ownedSessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name || 'Sanal Cüzdan'}
                </option>
              ))}
            </select>
          )}
          <Button
            size="sm"
            variant="secondary"
            loading={historyQuery.isFetching || closedTradesQuery.isFetching}
            onClick={handleRefreshAll}
            leftIcon={<RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
          >
            Yenile
          </Button>
        </div>
      </div>

      {data?.coverage === 'BUILDING' && (
        <div
          role="status"
          className="rounded-none border border-[#0a0a0a] bg-[#f5f5f5] p-4 text-xs text-[#0a0a0a]"
        >
          <strong>İşlem Geçmişi Projeksiyonu İnşa Ediliyor (BUILDING):</strong> Raporlama
          servisi henüz olayları indeksliyor. Gerçek zamanlı kapanış kayıtları aşağıda gösterilmektedir.
        </div>
      )}

      {showSummaryStrip && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          <Card className="p-3">
            <div className="text-[11px] text-[#737373]">Kapanan İşlem</div>
            <div className="mt-1 font-mono text-base font-bold text-[#0a0a0a]">
              {kpiClosedCount}
            </div>
            <div className="mt-0.5 text-[10px] text-[#737373]">Başarı: {winRateText}</div>
          </Card>

          <Card className="p-3">
            <div className="text-[11px] text-[#737373]">Brüt PnL</div>
            <div className={`mt-1 font-mono text-base font-bold ${pnlToneClass(kpiGrossPnl)}`}>
              {formatSignedMoney(kpiGrossPnl, currency)}
            </div>
            <div className="mt-0.5 text-[10px] text-[#737373]">Komisyon öncesi</div>
          </Card>

          <Card className="p-3">
            <div className="text-[11px] text-[#737373]">Toplam Ücret</div>
            <div className="mt-1 font-mono text-base font-semibold text-[#525252]">
              −{formatMoney(kpiFees, currency)}
            </div>
            <div className="mt-0.5 text-[10px] text-[#737373]">Açılış + kapanış komisyonu</div>
          </Card>

          <Card className="p-3">
            <div className="text-[11px] text-[#737373]">İşaretli Fonlama</div>
            <div className={`mt-1 font-mono text-base font-semibold ${pnlToneClass(kpiFunding)}`}>
              {formatSignedMoney(kpiFunding, currency)}
            </div>
            <div className="mt-0.5 text-[10px] text-[#737373]">Fonlama neti</div>
          </Card>

          <Card className="p-3">
            <div className="text-[11px] text-[#737373]">Net Gerçekleşen PnL</div>
            <div className={`mt-1 font-mono text-base font-bold ${pnlToneClass(kpiNetPnl)}`}>
              {formatSignedMoney(kpiNetPnl, currency)}
            </div>
            <div className="mt-0.5 text-[10px] text-[#737373]">Maliyetler düşülmüş net</div>
          </Card>
        </div>
      )}

      <Card>
        <CardHeader
          title="Filtreleme ve Cursor Sayfalama"
          subtitle={`Sayfa: ${cursorStack.length + 1} · Kapsam: ${
            data?.coverage ?? 'READY'
          } · Projeksiyon Zamanı: ${formatTimestamp(closedDirect?.asOf ?? data?.projectionAsOf, timezone)}`}
          action={
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={cursorStack.length === 0 || historyQuery.isFetching}
                onClick={() => setCursorStack((prev) => prev.slice(0, -1))}
              >
                ← Önceki Sayfa
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={!data?.nextCursor || historyQuery.isFetching}
                onClick={() => {
                  if (data?.nextCursor) {
                    setCursorStack((prev) => [...prev, data.nextCursor!]);
                  }
                }}
              >
                Sonraki Sayfa →
              </Button>
            </div>
          }
        />

        <div className="p-4 space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <FieldGroup label="Enstrüman Filtresi">
              {(id) => (
                <TextInput
                  id={id}
                  placeholder="Örn: BTCUSDT"
                  value={symbolFilter}
                  onChange={(e) => setSymbolFilter(e.target.value)}
                />
              )}
            </FieldGroup>
            <FieldGroup label="Yön Filtresi">
              {(id) => (
                <SelectInput
                  id={id}
                  value={sideFilter}
                  onChange={(e) => setSideFilter(e.target.value as 'ALL' | 'LONG' | 'SHORT')}
                >
                  <option value="ALL">Tümü (LONG + SHORT)</option>
                  <option value="LONG">▲ LONG</option>
                  <option value="SHORT">▼ SHORT</option>
                </SelectInput>
              )}
            </FieldGroup>
            <FieldGroup label="Kayıt Türü">
              {(id) => (
                <SelectInput
                  id={id}
                  value={statusFilter}
                  onChange={(e) =>
                    setStatusFilter(
                      e.target.value as 'CLOSED_ONLY' | 'ALL' | 'LIQUIDATED' | 'PARTIAL_CLOSED',
                    )
                  }
                >
                  <option value="CLOSED_ONLY">Kapanan İşlemler (Tümü)</option>
                  <option value="PARTIAL_CLOSED">Yalnız Kısmi Kapanışlar</option>
                  <option value="LIQUIDATED">Yalnız Likidasyonlar</option>
                  <option value="ALL">Açık Pozisyonlar Dahil</option>
                </SelectInput>
              )}
            </FieldGroup>
          </div>

          {historyQuery.isLoading && closedTradesQuery.isLoading ? (
            <div className="py-12 text-center text-sm text-[#737373]">
              İşlem geçmişi yükleniyor...
            </div>
          ) : historyQuery.isError && closedTradesQuery.isError ? (
            <ErrorBanner
              error={historyQuery.error}
              onRetry={handleRefreshAll}
            />
          ) : filteredItems.length === 0 ? (
            <div className="py-10 text-center text-xs text-[#737373]">
              Bu sayfada eşleşen işlem kaydı bulunamadı.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs tabular-nums">
                <thead>
                  <tr className="border-b border-[#e5e5e5] text-[#737373]">
                    <th className="py-2 pr-3">Kapanış Zamanı</th>
                    <th className="py-2 px-2">Enstrüman</th>
                    <th className="py-2 px-2">Yön</th>
                    <th className="py-2 px-2">Durum</th>
                    <th className="py-2 px-2">Likidasyon</th>
                    <th className="py-2 px-2 text-right">Brüt PnL</th>
                    <th className="py-2 px-2 text-right">Ücret (Fees)</th>
                    <th className="py-2 px-2 text-right">Fonlama</th>
                    <th className="py-2 px-2 text-right">Lik. Ücreti</th>
                    <th className="py-2 pl-2 text-right">Net PnL</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#e5e5e5]">
                  {filteredItems.map((trade) => {
                    const isLiquidated = trade.status === 'LIQUIDATED';
                    const isOpen = trade.status === 'OPEN';
                    const isPartial = trade.status === 'PARTIAL_CLOSED';
                    const horizonLabel = formatHorizonDurationLabel(trade.horizonSeconds);
                    const exitLabel = !isOpen
                      ? formatExitReasonLabel(trade.exitReason, trade.earlyClosed)
                      : null;

                    return (
                      <tr key={trade.rowKey} className="hover:bg-[#f5f5f5]">
                        <td className="py-2.5 pr-3 font-mono text-[#525252]">
                          <div>
                            {isOpen
                              ? 'Açık (Henüz Kapanmadı)'
                              : formatTimestamp(trade.closedAt ?? trade.openedAt, timezone)}
                          </div>
                          <div className="text-[10px] text-[#737373]">
                            Açılış: {formatTimestamp(trade.openedAt, timezone)}
                          </div>
                        </td>
                        <td className="py-2.5 px-2 font-mono">
                          <div className="font-semibold text-[#0a0a0a]">
                            {trade.symbol || trade.instrumentId}
                          </div>
                          {(trade.quantity || trade.entryPrice) && (
                            <div className="text-[10px] text-[#737373]">
                              {trade.quantity ? `${formatQuantity(trade.quantity)} · ` : ''}
                              {trade.entryPrice ? `${formatPrice(trade.entryPrice)}` : ''}
                              {trade.closePrice ? ` → ${formatPrice(trade.closePrice)}` : ''}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-2">
                          <SideBadge side={trade.side} />
                        </td>
                        <td className="py-2.5 px-2">
                          <div className="space-y-1">
                            <Badge
                              tone={
                                isLiquidated
                                  ? 'danger'
                                  : isOpen
                                    ? 'accent'
                                    : isPartial
                                      ? 'wait'
                                      : 'neutral'
                              }
                            >
                              {trade.status}
                            </Badge>
                            {(exitLabel || horizonLabel) && (
                              <div className="text-[10px] text-[#737373]">
                                {exitLabel}
                                {exitLabel && horizonLabel ? ' · ' : ''}
                                {horizonLabel ? `Vade: ${horizonLabel}` : ''}
                              </div>
                            )}
                          </div>
                        </td>
                        <td className="py-2.5 px-2">
                          {isLiquidated ? (
                            <Badge tone="danger">
                              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                              Likit Oldu
                            </Badge>
                          ) : (
                            <span className="text-[#737373]">—</span>
                          )}
                        </td>
                        <td
                          className={`py-2.5 px-2 text-right font-mono ${pnlToneClass(
                            trade.realizedPnl,
                          )}`}
                        >
                          {formatSignedMoney(trade.realizedPnl, currency)}
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono text-[#525252]">
                          −{formatMoney(trade.totalFees, currency)}
                        </td>
                        <td
                          className={`py-2.5 px-2 text-right font-mono ${pnlToneClass(
                            trade.signedFunding,
                          )}`}
                        >
                          {formatSignedMoney(trade.signedFunding, currency)}
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono text-[#dc2626]">
                          {formatMoney(trade.liquidationFees, currency)}
                        </td>
                        <td
                          className={`py-2.5 pl-2 text-right font-mono font-semibold ${pnlToneClass(
                            trade.netRealizedPnl,
                          )}`}
                        >
                          {formatSignedMoney(trade.netRealizedPnl, currency)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
