import { useCallback, useMemo, useRef, useState } from 'react';
import {
  mergeLiveSnapshotIntoCandles,
  reconcileIncomingCandles,
  useLiveMarketQuoteStream,
  type LiveQuoteSnapshot,
} from './liveMarketStream';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Time } from 'lightweight-charts';
import {
  ArrowDownRight,
  ArrowUpRight,
  Search,
  Star,
  TrendingUp,
} from 'lucide-react';
import type { CandleSeriesResponse } from '@/shared/contracts/types';
import { toChartNumber } from '@/shared/formatting/chartNumber';
import {
  formatPrice,
  formatRatioPercent,
  formatTimestamp,
} from '@/shared/formatting/formatters';
import { useAuth } from '@/features/auth/AuthContext';
import { Badge, Skeleton } from '@/shared/ui/Primitives';
import { queryKeys } from '@/shared/api/queryKeys';
import { cn } from '@/shared/ui/cn';
import { marketApi, type BinanceTickerItem } from './api';
import { useFavoriteInstruments } from './useFavoriteInstruments';
import {
  resolveCandleRequestParams,
  type ChartStyle,
  type ChartTimeframe,
} from './chartTheme';
import { InteractiveChartSurface, type FormattedChartBar } from './InteractiveChartSurface';

const INTERVALS: { value: ChartTimeframe; label: string; title?: string }[] = [
  { value: '1m', label: '1dk' },
  { value: '5m', label: '5dk' },
  { value: '15m', label: '15dk' },
  { value: '1h', label: '1s' },
  { value: '4h', label: '4s' },
  { value: '1d', label: '1G' },
  { value: '1y', label: '1Y', title: '1 Yıllık Günlük Mum Grafiği (365 Gün)' },
];

type WatchlistFilter = 'ALL' | 'GAINERS' | 'LOSERS' | 'VOLUME';

interface CrosshairLegend {
  timeText: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  changePct: number;
  ma7: number | null;
  ma25: number | null;
}

function formatCompactUsdt(val: string | number | undefined): string {
  const num = typeof val === 'number' ? val : Number(val ?? 0);
  if (!Number.isFinite(num) || num <= 0) return '0,00';
  if (num >= 1_000_000_000) {
    return `${(num / 1_000_000_000).toLocaleString('tr-TR', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })} Mrd`;
  }
  if (num >= 1_000_000) {
    return `${(num / 1_000_000).toLocaleString('tr-TR', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })} Mn`;
  }
  if (num >= 1_000) {
    return `${(num / 1_000).toLocaleString('tr-TR', {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    })} B`;
  }
  return num.toLocaleString('tr-TR', { maximumFractionDigits: 2 });
}

function computeSma(
  data: { time: Time; close: number }[],
  period: number,
): { time: Time; value: number }[] {
  const result: { time: Time; value: number }[] = [];
  if (data.length < period) return result;
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    sum += data[i].close;
    if (i >= period) {
      sum -= data[i - period].close;
    }
    if (i >= period - 1) {
      result.push({
        time: data[i].time,
        value: sum / period,
      });
    }
  }
  return result;
}

export function BinanceMarketTerminal() {
  const { timezone } = useAuth();
  const { canFavorite, isFavorite, toggleFavorite, partitionByFavorites } = useFavoriteInstruments();
  const queryClient = useQueryClient();
  const [selectedSymbol, setSelectedSymbol] = useState<string>('BTCUSDT');
  const [interval, setIntervalState] = useState<ChartTimeframe>('15m');
  const [chartStyle, setChartStyle] = useState<ChartStyle>('CANDLE');
  const [showMa7, setShowMa7] = useState<boolean>(true);
  const [showMa25, setShowMa25] = useState<boolean>(true);
  const [showVolume, setShowVolume] = useState<boolean>(true);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [watchlistFilter, setWatchlistFilter] = useState<WatchlistFilter>('ALL');
  const [hoveredBar, setHoveredBar] = useState<CrosshairLegend | null>(null);

  const timezoneRef = useRef(timezone);
  timezoneRef.current = timezone;

  const tickersQuery = useQuery({
    queryKey: ['market', 'binance-tickers'],
    queryFn: ({ signal }) => marketApi.listTickers({ limit: 100, signal }),
    refetchInterval: 2_000,
  });

  const liveStream = useLiveMarketQuoteStream({
    enabled: Boolean(selectedSymbol),
    instrumentId: selectedSymbol,
  });

  const quoteQuery = useQuery({
    queryKey: queryKeys.market.quote(selectedSymbol),
    queryFn: ({ signal }) => marketApi.getSnapshot(selectedSymbol, signal),
    refetchInterval: liveStream.status === 'LIVE' ? false : 1_500,
  });

  const candleRequest = useMemo(() => resolveCandleRequestParams(interval, 150), [interval]);

  const candlesQuery = useQuery({
    queryKey: queryKeys.market.candles(selectedSymbol, candleRequest.cacheTag),
    queryFn: async ({ signal }) => {
      const req = resolveCandleRequestParams(interval, 150);
      const next = await marketApi.getCandles(
        {
          instrumentId: selectedSymbol,
          interval: req.interval,
          limit: req.limit,
          startTime: req.startTime,
        },
        signal,
      );
      const prev = queryClient.getQueryData<CandleSeriesResponse>(
        queryKeys.market.candles(selectedSymbol, req.cacheTag),
      );
      return reconcileIncomingCandles(prev, next);
    },
    refetchInterval: interval === '1m' ? 1_500 : 2_500,
  });

  const liveCandles = useMemo(
    () => mergeLiveSnapshotIntoCandles(candlesQuery.data, quoteQuery.data),
    [candlesQuery.data, quoteQuery.data],
  );

  const allTickers = useMemo(() => tickersQuery.data?.items ?? [], [tickersQuery.data]);

  const activeTicker: BinanceTickerItem | undefined = useMemo(
    () => allTickers.find((t) => t.symbol === selectedSymbol) ?? allTickers[0],
    [allTickers, selectedSymbol],
  );

  const filteredWatchlist = useMemo(() => {
    const q = searchQuery.trim().toUpperCase();
    const list = allTickers.filter(
      (item) => !q || item.symbol.includes(q) || item.baseAsset.includes(q),
    );

    let result = list;
    if (watchlistFilter === 'GAINERS') {
      result = [...list]
        .filter((i) => Number(i.priceChangePercent) > 0)
        .sort((a, b) => Number(b.priceChangePercent) - Number(a.priceChangePercent));
    } else if (watchlistFilter === 'LOSERS') {
      result = [...list]
        .filter((i) => Number(i.priceChangePercent) < 0)
        .sort((a, b) => Number(a.priceChangePercent) - Number(b.priceChangePercent));
    } else if (watchlistFilter === 'VOLUME') {
      result = [...list].sort((a, b) => Number(b.quoteVolume) - Number(a.quoteVolume));
    }
    return partitionByFavorites(result);
  }, [allTickers, partitionByFavorites, searchQuery, watchlistFilter]);

  const formattedBars: FormattedChartBar[] = useMemo(() => {
    const rawBars = liveCandles?.bars ?? [];
    if (rawBars.length === 0) return [];
    const sorted = [...rawBars].sort(
      (a, b) => new Date(a.openTime).getTime() - new Date(b.openTime).getTime(),
    );
    return sorted.map((bar) => ({
      time: Math.floor(new Date(bar.openTime).getTime() / 1000),
      openTimeIso: bar.openTime,
      open: toChartNumber(bar.open),
      high: toChartNumber(bar.high),
      low: toChartNumber(bar.low),
      close: toChartNumber(bar.close),
      volume: toChartNumber(bar.volume),
    }));
  }, [liveCandles]);

  const ma7SeriesData = useMemo(
    () =>
      computeSma(
        formattedBars.map((b) => ({ time: b.time as Time, close: b.close })),
        7,
      ),
    [formattedBars],
  );
  const ma25SeriesData = useMemo(
    () =>
      computeSma(
        formattedBars.map((b) => ({ time: b.time as Time, close: b.close })),
        25,
      ),
    [formattedBars],
  );

  const barByTimeMap = useMemo(
    () => new Map(formattedBars.map((b) => [b.time, b])),
    [formattedBars],
  );
  const ma7ByTimeMap = useMemo(
    () => new Map(ma7SeriesData.map((m) => [Number(m.time), m.value])),
    [ma7SeriesData],
  );
  const ma25ByTimeMap = useMemo(
    () => new Map(ma25SeriesData.map((m) => [Number(m.time), m.value])),
    [ma25SeriesData],
  );

  const handleCrosshairTimeChange = useCallback(
    (unixSeconds: number | null) => {
      if (unixSeconds === null) {
        setHoveredBar(null);
        return;
      }
      const bar = barByTimeMap.get(unixSeconds);
      if (!bar) {
        setHoveredBar(null);
        return;
      }
      const changePct = bar.open > 0 ? ((bar.close - bar.open) / bar.open) * 100 : 0;
      setHoveredBar({
        timeText: formatTimestamp(bar.openTimeIso ?? new Date(bar.time * 1000).toISOString(), timezoneRef.current),
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
        changePct,
        ma7: ma7ByTimeMap.get(unixSeconds) ?? null,
        ma25: ma25ByTimeMap.get(unixSeconds) ?? null,
      });
    },
    [barByTimeMap, ma7ByTimeMap, ma25ByTimeMap],
  );

  const defaultLegend: CrosshairLegend | null = useMemo(() => {
    if (formattedBars.length === 0) return null;
    const last = formattedBars[formattedBars.length - 1];
    const changePct = last.open > 0 ? ((last.close - last.open) / last.open) * 100 : 0;
    const m7 = ma7SeriesData.length > 0 ? ma7SeriesData[ma7SeriesData.length - 1].value : null;
    const m25 = ma25SeriesData.length > 0 ? ma25SeriesData[ma25SeriesData.length - 1].value : null;
    return {
      timeText: formatTimestamp(last.openTimeIso ?? new Date(last.time * 1000).toISOString(), timezone),
      open: last.open,
      high: last.high,
      low: last.low,
      close: last.close,
      volume: last.volume,
      changePct,
      ma7: m7,
      ma25: m25,
    };
  }, [formattedBars, ma7SeriesData, ma25SeriesData, timezone]);

  const activeLegend = hoveredBar ?? defaultLegend;
  const quote = quoteQuery.data as LiveQuoteSnapshot | undefined;

  const displayLastPrice = quote?.lastPrice ?? activeTicker?.lastPrice ?? '0';
  const displayMarkPrice = quote?.markPrice ?? activeTicker?.markPrice ?? '0';
  const displayIndexPrice = quote?.indexPrice ?? activeTicker?.indexPrice ?? displayMarkPrice;
  const displayBid = quote?.bid ?? displayLastPrice;
  const displayAsk = quote?.ask ?? displayLastPrice;
  const displayFunding = quote?.fundingRate ?? activeTicker?.fundingRate ?? '0.00010000';
  const displayChangePct = Number(quote?.priceChangePercent ?? activeTicker?.priceChangePercent ?? 0);
  const displayChangeAbs = quote?.priceChange ?? activeTicker?.priceChange ?? '0';
  const displayHigh = quote?.high24h ?? activeTicker?.highPrice ?? displayLastPrice;
  const displayLow = quote?.low24h ?? activeTicker?.lowPrice ?? displayLastPrice;
  const displayVolQuote = quote?.quoteVolume24h ?? activeTicker?.quoteVolume ?? '0';
  const isPositive24h = displayChangePct >= 0;

  return (
    <div className="mx-auto max-w-7xl space-y-6 px-4 py-8 sm:px-6">
      <section className="border border-[#e5e5e5] bg-white">
        {/* Sembol + 24s Piyasa Metrikleri */}
        <div className="grid grid-cols-2 gap-px border-b border-[#e5e5e5] bg-[#e5e5e5] sm:grid-cols-4 lg:grid-cols-9">
          <div className="col-span-2 flex items-center justify-between bg-white p-3.5 sm:col-span-2">
            <div>
              <div className="flex items-center gap-2">
                <span className="font-mono text-xl font-bold tracking-tight text-[#0a0a0a]">
                  {selectedSymbol}
                </span>
                <Badge tone="accent">PERP</Badge>
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-[#737373]">
                Binance Vadeli · USDT Uzlaşmalı
              </div>
            </div>
            <div className="text-right">
              <div
                data-testid="mark-price-value"
                className="font-mono text-lg font-bold tabular-nums text-[#0a0a0a]"
              >
                {formatPrice(displayLastPrice)}
              </div>
              <div
                className={cn(
                  'inline-flex items-center gap-0.5 font-mono text-xs font-semibold tabular-nums',
                  isPositive24h ? 'text-[#16a34a]' : 'text-[#dc2626]',
                )}
              >
                {isPositive24h ? (
                  <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <ArrowDownRight className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>
                  {isPositive24h ? '+' : ''}
                  {displayChangePct.toFixed(2)}% ({formatPrice(displayChangeAbs)})
                </span>
              </div>
            </div>
          </div>

          <div className="bg-white p-3">
            <div className="text-[10px] font-medium uppercase tracking-wider text-[#737373]">
              Mark Fiyatı
            </div>
            <div className="mt-1 font-mono text-xs font-semibold tabular-nums text-[#0a0a0a]">
              {formatPrice(displayMarkPrice)}
            </div>
          </div>

          <div className="bg-white p-3">
            <div className="text-[10px] font-medium uppercase tracking-wider text-[#737373]">
              Index Fiyatı
            </div>
            <div className="mt-1 font-mono text-xs font-semibold tabular-nums text-[#0a0a0a]">
              {formatPrice(displayIndexPrice)}
            </div>
          </div>

          <div className="bg-white p-3">
            <div className="text-[10px] font-medium uppercase tracking-wider text-[#737373]">
              24s Yüksek (High)
            </div>
            <div className="mt-1 font-mono text-xs font-semibold tabular-nums text-[#16a34a]">
              {formatPrice(displayHigh)}
            </div>
          </div>

          <div className="bg-white p-3">
            <div className="text-[10px] font-medium uppercase tracking-wider text-[#737373]">
              24s Düşük (Low)
            </div>
            <div className="mt-1 font-mono text-xs font-semibold tabular-nums text-[#dc2626]">
              {formatPrice(displayLow)}
            </div>
          </div>

          <div className="bg-white p-3">
            <div className="text-[10px] font-medium uppercase tracking-wider text-[#737373]">
              Alış (Bid) / Satış (Ask)
            </div>
            <div className="mt-1 font-mono text-[11px] font-medium tabular-nums">
              <span className="text-[#16a34a]">{formatPrice(displayBid)}</span>
              <span className="mx-1 text-[#a3a3a3]">/</span>
              <span className="text-[#dc2626]">{formatPrice(displayAsk)}</span>
            </div>
          </div>

          <div className="bg-white p-3">
            <div className="text-[10px] font-medium uppercase tracking-wider text-[#737373]">
              24s Hacim (USDT)
            </div>
            <div className="mt-1 font-mono text-xs font-semibold tabular-nums text-[#0a0a0a]">
              {formatCompactUsdt(displayVolQuote)} USDT
            </div>
          </div>

          <div className="bg-white p-3">
            <div className="text-[10px] font-medium uppercase tracking-wider text-[#737373]">
              Fonlama (Funding)
            </div>
            <div className="mt-1 font-mono text-xs font-semibold tabular-nums text-[#0a0a0a]">
              {formatRatioPercent(displayFunding, 4)}
            </div>
          </div>
        </div>

        {/* Ana Çalışma Alanı: Sol/Orta Grafik + Sağ Binance İzleme Listesi */}
        <div className="grid grid-cols-1 divide-y divide-[#e5e5e5] lg:grid-cols-[1fr_340px] lg:divide-x lg:divide-y-0">
          {/* Sol: Grafik ve Kontrol Çubuğu */}
          <div className="flex min-w-0 flex-col bg-white">
            {/* Üst Grafik Araç Çubuğu */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#e5e5e5] bg-[#f5f5f5] px-4 py-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 font-mono text-[11px] font-semibold uppercase tracking-wider text-[#737373]">
                  Periyot:
                </span>
                {INTERVALS.map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    title={item.title}
                    aria-pressed={interval === item.value}
                    onClick={() => setIntervalState(item.value)}
                    className={cn(
                      'border px-2.5 py-1 font-mono text-xs transition-colors',
                      interval === item.value
                        ? 'border-[#0a0a0a] bg-[#0a0a0a] font-semibold text-white'
                        : 'border-[#e5e5e5] bg-white text-[#525252] hover:border-[#0a0a0a] hover:text-[#0a0a0a]',
                    )}
                  >
                    {item.label}
                  </button>
                ))}

                <span className="mx-1.5 h-4 w-px bg-[#d4d4d4]" aria-hidden="true" />

                <div className="flex items-center gap-1" role="group" aria-label="Grafik türü">
                  <button
                    type="button"
                    onClick={() => setChartStyle('CANDLE')}
                    aria-pressed={chartStyle === 'CANDLE'}
                    className={cn(
                      'border px-2 py-1 font-mono text-xs transition-colors',
                      chartStyle === 'CANDLE'
                        ? 'border-[#0a0a0a] bg-[#0a0a0a] font-semibold text-white'
                        : 'border-[#e5e5e5] bg-white text-[#525252] hover:border-[#0a0a0a] hover:text-[#0a0a0a]',
                    )}
                  >
                    Mum
                  </button>
                  <button
                    type="button"
                    onClick={() => setChartStyle('VOLUME_CANDLE')}
                    aria-pressed={chartStyle === 'VOLUME_CANDLE'}
                    className={cn(
                      'border px-2 py-1 font-mono text-xs transition-colors',
                      chartStyle === 'VOLUME_CANDLE'
                        ? 'border-[#16a34a] bg-[#16a34a] font-semibold text-white'
                        : 'border-[#e5e5e5] bg-white text-[#525252] hover:border-[#16a34a] hover:text-[#16a34a]',
                    )}
                  >
                    Hacimli Mum
                  </button>
                  <button
                    type="button"
                    onClick={() => setChartStyle('AREA')}
                    aria-pressed={chartStyle === 'AREA'}
                    className={cn(
                      'border px-2 py-1 font-mono text-xs transition-colors',
                      chartStyle === 'AREA'
                        ? 'border-[#0a0a0a] bg-[#0a0a0a] font-semibold text-white'
                        : 'border-[#e5e5e5] bg-white text-[#525252] hover:border-[#0a0a0a] hover:text-[#0a0a0a]',
                    )}
                  >
                    Alan
                  </button>
                </div>
              </div>

              {/* Teknik Göstergeler (MA7, MA25, Volume) */}
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setShowMa7((v) => !v)}
                  className={cn(
                    'border px-2 py-1 font-mono text-[11px] transition-colors',
                    showMa7
                      ? 'border-[#d97706] bg-[#d97706] text-white'
                      : 'border-[#e5e5e5] bg-white text-[#737373]',
                  )}
                >
                  MA(7)
                </button>
                <button
                  type="button"
                  onClick={() => setShowMa25((v) => !v)}
                  className={cn(
                    'border px-2 py-1 font-mono text-[11px] transition-colors',
                    showMa25
                      ? 'border-[#7c3aed] bg-[#7c3aed] text-white'
                      : 'border-[#e5e5e5] bg-white text-[#737373]',
                  )}
                >
                  MA(25)
                </button>
                <button
                  type="button"
                  onClick={() => setShowVolume((v) => !v)}
                  className={cn(
                    'border px-2 py-1 font-mono text-[11px] transition-colors',
                    showVolume
                      ? 'border-[#16a34a] bg-[#16a34a] text-white'
                      : 'border-[#e5e5e5] bg-white text-[#737373]',
                  )}
                >
                  Hacim (Vol)
                </button>
              </div>
            </div>

            {/* OHLCV + MA Crosshair Bilgi Şeridi */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#e5e5e5] bg-white px-4 py-2 font-mono text-[11px] tabular-nums">
              {activeLegend ? (
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-semibold text-[#0a0a0a]">
                    {selectedSymbol} · {interval}
                  </span>
                  <span className="text-[#737373]">
                    A: <strong className="text-[#0a0a0a]">{formatPrice(String(activeLegend.open))}</strong>
                  </span>
                  <span className="text-[#737373]">
                    Y: <strong className="text-[#16a34a]">{formatPrice(String(activeLegend.high))}</strong>
                  </span>
                  <span className="text-[#737373]">
                    D: <strong className="text-[#dc2626]">{formatPrice(String(activeLegend.low))}</strong>
                  </span>
                  <span className="text-[#737373]">
                    K:{' '}
                    <strong
                      className={activeLegend.changePct >= 0 ? 'text-[#16a34a]' : 'text-[#dc2626]'}
                    >
                      {formatPrice(String(activeLegend.close))}
                    </strong>
                  </span>
                  <span
                    className={cn(
                      'font-semibold',
                      activeLegend.changePct >= 0 ? 'text-[#16a34a]' : 'text-[#dc2626]',
                    )}
                  >
                    ({activeLegend.changePct >= 0 ? '+' : ''}
                    {activeLegend.changePct.toFixed(2)}%)
                  </span>
                  <span className="text-[#737373]">
                    Hacim: <strong className="text-[#0a0a0a]">{formatPrice(String(activeLegend.volume), 2)}</strong>
                  </span>
                  {showMa7 && activeLegend.ma7 !== null && (
                    <span className="text-[#d97706]">
                      MA(7): <strong>{formatPrice(String(activeLegend.ma7))}</strong>
                    </span>
                  )}
                  {showMa25 && activeLegend.ma25 !== null && (
                    <span className="text-[#7c3aed]">
                      MA(25): <strong>{formatPrice(String(activeLegend.ma25))}</strong>
                    </span>
                  )}
                </div>
              ) : (
                <span className="text-[#737373]">Canlı Binance mum verileri yükleniyor...</span>
              )}
              {activeLegend && (
                <span className="text-[#737373]">{activeLegend.timeText}</span>
              )}
            </div>

            {/* Grafik + Çizim Araçları Alanı */}
            <div className="relative flex-1 p-2">
              {candlesQuery.isLoading ? (
                <Skeleton className="h-[460px] w-full" />
              ) : formattedBars.length > 0 ? (
                <InteractiveChartSurface
                  symbol={selectedSymbol}
                  interval={interval}
                  bars={formattedBars}
                  chartStyle={chartStyle}
                  showVolume={showVolume}
                  showMa7={showMa7}
                  showMa25={showMa25}
                  ma7Data={ma7SeriesData}
                  ma25Data={ma25SeriesData}
                  timezone={timezone}
                  height={460}
                  containerTestId="landing-binance-chart"
                  onCrosshairTimeChange={handleCrosshairTimeChange}
                  fallbackContent={
                    <div className="flex h-[460px] flex-col items-center justify-center border border-[#e5e5e5] bg-[#f5f5f5] p-6 text-center font-mono text-xs text-[#0a0a0a]">
                      <TrendingUp className="mb-2 h-6 w-6 text-[#16a34a]" aria-hidden="true" />
                      <div>
                        {selectedSymbol} ({interval}) — {formattedBars.length} doğrulanmış Binance mumu
                        hazır.
                      </div>
                    </div>
                  }
                />
              ) : (
                <div className="flex h-[460px] flex-col items-center justify-center border border-[#e5e5e5] bg-[#f5f5f5] p-6 text-center font-mono text-xs text-[#0a0a0a]">
                  <TrendingUp className="mb-2 h-6 w-6 text-[#16a34a]" aria-hidden="true" />
                  <div>{selectedSymbol} ({interval}) için mum verisi bekleniyor.</div>
                </div>
              )}
            </div>
          </div>

          {/* Sağ: Canlı Binance Varlık İzleme Listesi (Watchlist) */}
          <div className="flex h-[590px] flex-col bg-white">
            <div className="space-y-2.5 border-b border-[#e5e5e5] p-3">
              <div className="flex items-center justify-between">
                <span className="font-mono text-xs font-semibold uppercase tracking-wider text-[#0a0a0a]">
                  Binance Varlıklar ({filteredWatchlist.length})
                </span>
                <span className="font-mono text-[10px] text-[#737373]">USDT-M PERP</span>
              </div>

              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[#737373]"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  aria-label="Binance varlık ara"
                  placeholder="Coin ara (BTC, ETH, SOL, PEPE, AVAX)..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="h-8 w-full border border-[#e5e5e5] bg-[#f5f5f5] pl-8 pr-3 text-xs text-[#0a0a0a] placeholder:text-[#737373] focus:border-[#0a0a0a] focus:bg-white focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-4 gap-1">
                {(
                  [
                    { id: 'ALL', label: 'Tümü' },
                    { id: 'GAINERS', label: 'Yükselen' },
                    { id: 'LOSERS', label: 'Düşen' },
                    { id: 'VOLUME', label: 'Hacim' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setWatchlistFilter(tab.id)}
                    className={cn(
                      'border py-1 font-mono text-[10px] font-medium uppercase transition-colors',
                      watchlistFilter === tab.id
                        ? 'border-[#0a0a0a] bg-[#0a0a0a] text-white'
                        : 'border-[#e5e5e5] bg-[#f5f5f5] text-[#737373] hover:text-[#0a0a0a]',
                    )}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Watchlist Tablo Başlığı */}
            <div className="grid grid-cols-[1.2fr_1fr_0.9fr] border-b border-[#e5e5e5] bg-[#f5f5f5] px-3 py-1.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-[#737373]">
              <span>Sembol</span>
              <span className="text-right">Son Fiyat</span>
              <span className="text-right">24s %</span>
            </div>

            {/* Watchlist Satırları */}
            <div className="flex-1 divide-y divide-[#e5e5e5] overflow-y-auto">
              {tickersQuery.isLoading ? (
                <div className="space-y-2 p-3">
                  <Skeleton className="h-10 w-full" />
                  <Skeleton className="h-10 w-full" />
                  <Skeleton className="h-10 w-full" />
                  <Skeleton className="h-10 w-full" />
                  <Skeleton className="h-10 w-full" />
                </div>
              ) : (
                filteredWatchlist.map((item) => {
                  const isSelected = item.symbol === selectedSymbol;
                  const pct = Number(item.priceChangePercent);
                  const isUp = pct >= 0;
                  const fav = isFavorite(item.symbol);

                  return (
                    <div
                      key={item.symbol}
                      data-testid={`watchlist-row-${item.symbol}`}
                      className={cn(
                        'flex w-full items-stretch transition-colors',
                        isSelected
                          ? 'bg-[#0a0a0a] text-white'
                          : 'bg-white text-[#0a0a0a] hover:bg-[#f5f5f5]',
                      )}
                    >
                      {canFavorite && (
                        <button
                          type="button"
                          data-testid={`watchlist-star-${item.symbol}`}
                          aria-label={fav ? 'Favorilerden çıkar' : 'Favorilere ekle'}
                          aria-pressed={fav}
                          onClick={() => toggleFavorite(item.symbol)}
                          className={cn(
                            'flex shrink-0 items-center justify-center pl-2.5 pr-1 transition-colors',
                            isSelected
                              ? 'text-white/70 hover:text-amber-300'
                              : 'text-[#a3a3a3] hover:text-amber-500',
                          )}
                        >
                          <Star
                            className={cn(
                              'h-3.5 w-3.5',
                              fav && 'fill-amber-400 text-amber-400',
                            )}
                            aria-hidden="true"
                          />
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => setSelectedSymbol(item.symbol)}
                        className={cn(
                          'grid min-w-0 flex-1 grid-cols-[1.2fr_1fr_0.9fr] items-center py-2.5 pr-3 text-left',
                          canFavorite ? 'pl-1' : 'pl-3',
                        )}
                      >
                        <div>
                          <div className="font-mono text-xs font-bold">{item.symbol}</div>
                          <div
                            className={cn(
                              'font-mono text-[10px]',
                              isSelected ? 'text-[#a3a3a3]' : 'text-[#737373]',
                            )}
                          >
                            Hacim: {formatCompactUsdt(item.quoteVolume)}
                          </div>
                        </div>

                        <div className="text-right font-mono text-xs font-semibold tabular-nums">
                          {formatPrice(item.lastPrice)}
                        </div>

                        <div className="text-right">
                          <span
                            className={cn(
                              'inline-block border px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums',
                              isSelected
                                ? isUp
                                  ? 'border-emerald-400/40 bg-emerald-500/20 text-emerald-300'
                                  : 'border-red-400/40 bg-red-500/20 text-red-300'
                                : isUp
                                  ? 'border-[#16a34a]/40 bg-emerald-50 text-[#15803d]'
                                  : 'border-[#dc2626] bg-red-50 text-[#dc2626]',
                            )}
                          >
                            {isUp ? '+' : ''}
                            {pct.toFixed(2)}%
                          </span>
                        </div>
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
