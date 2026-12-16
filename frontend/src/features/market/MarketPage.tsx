import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowRight, BrainCircuit } from 'lucide-react';
import type { CandleSeriesResponse, InstrumentItem } from '@/shared/contracts/types';
import { queryKeys } from '@/shared/api/queryKeys';
import { useAuth } from '@/features/auth/AuthContext';
import { loadPersistedJobs } from '@/shared/storage/jobPersistence';
import { formatDecimal, formatReasonCode } from '@/shared/formatting/formatters';
import { Badge, Button, Card, CardHeader } from '@/shared/ui/Primitives';
import { ConnectionStatusBadge } from '@/shared/ui/Feedback';
import { marketApi } from './api';
import { candleRefetchIntervalMs, parseChartTimeframe, resolveCandleRequestParams, type ChartTimeframe } from './chartTheme';
import { InstrumentSelector } from './InstrumentSelector';
import { PriceCard } from './PriceCard';
import { CandleChart } from './CandleChart';
import { useHistoricalCandleBackfill } from './useHistoricalCandleBackfill';
import {
  mergeLiveSnapshotIntoCandles,
  reconcileIncomingCandles,
  useLiveMarketQuoteStream,
} from './liveMarketStream';

export function MarketPage() {
  const { user, timezone } = useAuth();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const [selectedInstrument, setSelectedInstrument] = useState<InstrumentItem | null>(null);

  const selectedId = selectedInstrument?.instrumentId ?? searchParams.get('instrumentId');
  const intervalParam = parseChartTimeframe(searchParams.get('interval'));
  const candleReq = useMemo(() => resolveCandleRequestParams(intervalParam, 120), [intervalParam]);

  const stream = useLiveMarketQuoteStream({
    enabled: Boolean(selectedId),
    instrumentId: selectedId,
    symbol: selectedInstrument?.symbol,
  });

  const quoteQuery = useQuery({
    queryKey: queryKeys.market.quote(selectedId ?? ''),
    queryFn: ({ signal }) => marketApi.getSnapshot(selectedId!, signal),
    enabled: Boolean(selectedId),
    refetchInterval: stream.status === 'LIVE' ? 3_000 : 2_000,
  });

  const candlesQuery = useQuery({
    queryKey: queryKeys.market.candles(selectedId ?? '', candleReq.cacheTag),
    queryFn: async ({ signal }) => {
      const req = resolveCandleRequestParams(intervalParam, 120);
      const next = await marketApi.getCandles(
        {
          instrumentId: selectedId!,
          interval: req.interval,
          limit: req.limit,
          startTime: req.startTime,
        },
        signal,
      );
      const prev = queryClient.getQueryData<CandleSeriesResponse>(
        queryKeys.market.candles(selectedId ?? '', req.cacheTag),
      );
      return reconcileIncomingCandles(prev, next);
    },
    enabled: Boolean(selectedId),
    refetchInterval: candleRefetchIntervalMs(intervalParam),
  });

  const baseLiveCandles = useMemo(
    () => mergeLiveSnapshotIntoCandles(candlesQuery.data, quoteQuery.data),
    [candlesQuery.data, quoteQuery.data]
  );

  const backfill = useHistoricalCandleBackfill({
    instrumentId: selectedId,
    interval: candleReq.interval,
    liveSeries: baseLiveCandles,
  });
  const liveCandles = backfill.series;

  const activeSessionId = loadPersistedJobs(user?.id).activeSessionId;

  const handleSelectInstrument = (inst: InstrumentItem) => {
    setSelectedInstrument(inst);
    const next = new URLSearchParams(searchParams);
    next.set('instrumentId', inst.instrumentId);
    setSearchParams(next, { replace: true });
  };

  const handleIntervalChange = (nextInterval: ChartTimeframe) => {
    const next = new URLSearchParams(searchParams);
    next.set('interval', nextInterval);
    setSearchParams(next, { replace: true });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#0a0a0a]">
            Dinamik Piyasa Kataloğu ve Veri Kapsamı
          </h1>
          <p className="mt-0.5 text-xs text-[#737373]">
            Sözleşmeler sunucudan dinamik sorgulanır; mark fiyatı, son işlem ve veri boşlukları
            ayrı ayrı raporlanır.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ConnectionStatusBadge state={stream.status} />
          {activeSessionId && selectedId && (
            <>
              <Link
                to={`/analysis/${activeSessionId}?instrumentId=${encodeURIComponent(selectedId)}`}
              >
                <Button
                  variant="secondary"
                  size="sm"
                  leftIcon={<BrainCircuit className="h-4 w-4" aria-hidden="true" />}
                >
                  AI Analizine Gönder
                </Button>
              </Link>
              <Link to={`/trade/${activeSessionId}?instrumentId=${encodeURIComponent(selectedId)}`}>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={selectedInstrument ? !selectedInstrument.capabilities.paperTradable : false}
                  leftIcon={<ArrowRight className="h-4 w-4" aria-hidden="true" />}
                >
                  Sanal İşlem Ekranında Aç
                </Button>
              </Link>
            </>
          )}
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
        <div className="h-[520px] lg:h-[760px]">
          <InstrumentSelector
            selectedInstrumentId={selectedId}
            onSelectInstrument={handleSelectInstrument}
          />
        </div>

        <div className="space-y-4">
          <PriceCard
            snapshot={quoteQuery.data}
            exchangeLabel={
              selectedInstrument
                ? `${selectedInstrument.exchangeId} · ${selectedInstrument.contractType}`
                : undefined
            }
            loading={quoteQuery.isLoading}
            error={quoteQuery.isError ? quoteQuery.error : null}
            onRetry={() => void quoteQuery.refetch()}
            timezone={timezone}
          />

          <CandleChart
            series={liveCandles}
            interval={intervalParam}
            onIntervalChange={handleIntervalChange}
            loading={candlesQuery.isLoading}
            error={candlesQuery.isError ? candlesQuery.error : null}
            onRetry={() => void candlesQuery.refetch()}
            timezone={timezone}
            height={520}
            initialVisibleBars={candleReq.initialVisibleBars}
            hasMoreHistory={backfill.hasMoreHistory}
            loadingHistory={backfill.loadingHistory}
            onLoadMoreHistory={backfill.loadMoreHistory}
          />

          {selectedInstrument && (
            <Card>
              <CardHeader
                title="Sözleşme Kuralları ve Uygunluk Durumu"
                subtitle={`instrumentId: ${selectedInstrument.instrumentId} · Sürüm v${selectedInstrument.version}`}
              />
              <div className="grid gap-3 p-4 sm:grid-cols-4">
                <div className="rounded-none border border-[#e5e5e5] bg-[#f5f5f5] p-3">
                  <div className="text-[11px] text-[#737373]">Fiyat Adımı (Tick Size)</div>
                  <div className="mt-1 font-mono text-sm font-semibold text-[#0a0a0a] tabular-nums">
                    {formatDecimal(selectedInstrument.tickSize, {
                      minFractionDigits: 0,
                      maxFractionDigits: 8,
                    })}
                  </div>
                </div>
                <div className="rounded-none border border-[#e5e5e5] bg-[#f5f5f5] p-3">
                  <div className="text-[11px] text-[#737373]">Miktar Adımı (Step Size)</div>
                  <div className="mt-1 font-mono text-sm font-semibold text-[#0a0a0a] tabular-nums">
                    {formatDecimal(selectedInstrument.stepSize, {
                      minFractionDigits: 0,
                      maxFractionDigits: 8,
                    })}
                  </div>
                </div>
                <div className="rounded-none border border-[#e5e5e5] bg-[#f5f5f5] p-3">
                  <div className="text-[11px] text-[#737373]">Min. Notional</div>
                  <div className="mt-1 font-mono text-sm font-semibold text-[#0a0a0a] tabular-nums">
                    {formatDecimal(selectedInstrument.minNotional, { minFractionDigits: 2 })}{' '}
                    {selectedInstrument.settlementAsset}
                  </div>
                </div>
                <div className="rounded-none border border-[#e5e5e5] bg-[#f5f5f5] p-3">
                  <div className="text-[11px] text-[#737373]">Maks. Kaldıraç</div>
                  <div className="mt-1 font-mono text-sm font-semibold text-[#0a0a0a] tabular-nums">
                    {selectedInstrument.maxLeverage}x
                  </div>
                </div>
              </div>

              {selectedInstrument.capabilities.reasonCodes.length > 0 && (
                <div className="border-t border-[#e5e5e5] px-4 py-3">
                  <div className="text-xs font-medium text-[#0a0a0a]">Kısıt Nedenleri:</div>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {selectedInstrument.capabilities.reasonCodes.map((code) => (
                      <Badge key={code} tone="wait">
                        {formatReasonCode(code)}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
