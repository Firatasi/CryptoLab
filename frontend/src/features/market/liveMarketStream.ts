import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/shared/api/queryKeys';
import type {
  CandleBar,
  CandleInterval,
  CandleSeriesResponse,
  MarketSnapshot,
} from '@/shared/contracts/types';
import { useManagedSseStream } from '@/shared/stream/useManagedSseStream';

export interface LiveQuoteSnapshot extends MarketSnapshot {
  priceChange?: string;
  priceChangePercent?: string;
  high24h?: string;
  low24h?: string;
  quoteVolume24h?: string;
}

const INTERVAL_MS: Record<CandleInterval, number> = {
  '1m': 60_000,
  '3m': 180_000,
  '5m': 300_000,
  '15m': 900_000,
  '30m': 1_800_000,
  '1h': 3_600_000,
  '2h': 7_200_000,
  '4h': 14_400_000,
  '6h': 21_600_000,
  '8h': 28_800_000,
  '12h': 43_200_000,
  '1d': 86_400_000,
  '3d': 259_200_000,
  '1w': 604_800_000,
  '1M': 2_592_000_000,
};

function computeCandleBucketBounds(
  interval: CandleInterval,
  timestampMs: number
): { openMs: number; closeMs: number } | null {
  if (!Number.isFinite(timestampMs)) {
    return null;
  }
  const d = new Date(timestampMs);
  if (interval === '1M') {
    const openMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    const nextOpenMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
    return { openMs, closeMs: nextOpenMs - 1 };
  }
  if (interval === '1w') {
    const daySinceMonday = (d.getUTCDay() + 6) % 7;
    const openMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - daySinceMonday);
    return { openMs, closeMs: openMs + 7 * 86_400_000 - 1 };
  }
  const intervalMs = INTERVAL_MS[interval];
  if (!intervalMs) {
    return null;
  }
  const openMs = Math.floor(timestampMs / intervalMs) * intervalMs;
  return { openMs, closeMs: openMs + intervalMs - 1 };
}

const UUID_TO_SYMBOL: Record<string, string> = {
  '11111111-1111-4111-8111-111111111111': 'BTCUSDT',
  '22222222-2222-4222-8222-222222222222': 'ETHUSDT',
  '33333333-3333-4333-8333-333333333333': 'SOLUSDT',
  '44444444-4444-4444-8444-444444444444': 'BNBUSDT',
  '55555555-5555-4555-8555-555555555555': 'XRPUSDT',
  '66666666-6666-4666-8666-666666666666': 'DOGEUSDT',
  '77777777-7777-4777-8777-777777777777': 'ADAUSDT',
  '12121212-1212-4212-8212-121212121212': 'AVAXUSDT',
  '13131313-1313-4313-8313-131313131313': 'LINKUSDT',
  '14141414-1414-4414-8414-141414141414': 'SUIUSDT',
};

const DIRECT_WS_MIN_INTERVAL_MS = 80;

export function resolveCanonicalSymbol(idOrSymbol: string | null | undefined): string | null {
  if (!idOrSymbol) {
    return null;
  }
  const trimmed = idOrSymbol.trim();
  if (!trimmed) {
    return null;
  }
  return UUID_TO_SYMBOL[trimmed.toLowerCase()] ?? trimmed.toUpperCase();
}

function instrumentsMatch(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) {
    return true;
  }
  if (a === b) {
    return true;
  }
  const symA = resolveCanonicalSymbol(a);
  const symB = resolveCanonicalSymbol(b);
  return Boolean(symA && symB && symA === symB);
}

function mergeQuoteTick(
  prev: LiveQuoteSnapshot | undefined,
  next: Partial<LiveQuoteSnapshot>
): LiveQuoteSnapshot {
  const base = prev ?? ({} as Partial<LiveQuoteSnapshot>);
  return {
    ...base,
    ...next,
    instrumentId: next.instrumentId ?? base.instrumentId ?? '',
    symbol: next.symbol ?? base.symbol ?? '',
    markPrice: next.markPrice ?? base.markPrice ?? next.lastPrice ?? '0',
    lastPrice: next.lastPrice ?? base.lastPrice ?? next.bid ?? null,
    bid: next.bid ?? base.bid ?? null,
    ask: next.ask ?? base.ask ?? null,
    indexPrice: next.indexPrice ?? base.indexPrice,
    fundingRate: next.fundingRate ?? base.fundingRate,
    priceChange: next.priceChange ?? base.priceChange,
    priceChangePercent: next.priceChangePercent ?? base.priceChangePercent,
    high24h: next.high24h ?? base.high24h,
    low24h: next.low24h ?? base.low24h,
    quoteVolume24h: next.quoteVolume24h ?? base.quoteVolume24h,
    sourceTime: next.sourceTime ?? base.sourceTime ?? new Date().toISOString(),
    receivedAt: next.receivedAt ?? base.receivedAt ?? new Date().toISOString(),
    sequence: next.sequence ?? base.sequence ?? 0,
    quality: next.quality ?? base.quality ?? 'FRESH',
  };
}

function positiveDecimalString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) && num > 0 ? trimmed : null;
}

export interface ParsedBinanceStreamTick {
  quotePatch: Partial<LiveQuoteSnapshot>;
  hasTradePrice: boolean;
}

/**
 * Binance USD-M Futures birleşik WebSocket karesini (`@aggTrade`, `@bookTicker`, `@markPrice@1s`) ayrıştırır.
 * Son işlem (`lastPrice`), Mark Fiyatı (`markPrice`) ve Bid/Ask alanları birbirini asla ezmez.
 */
export function parseBinanceCombinedStreamFrame(
  rawJson: string,
  instrumentId: string,
  canonicalSymbol: string,
  nowIso = new Date().toISOString()
): ParsedBinanceStreamTick | null {
  let root: { stream?: string; data?: Record<string, unknown> } & Record<string, unknown>;
  try {
    root = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!root || typeof root !== 'object') {
    return null;
  }

  const streamName = typeof root.stream === 'string' ? root.stream : '';
  const data =
    root.data && typeof root.data === 'object' ? root.data : (root as Record<string, unknown>);
  const eventType = typeof data.e === 'string' ? data.e : '';
  const tradeMs = Number(data.E ?? data.T ?? Date.now());
  const sourceTime = Number.isFinite(tradeMs) ? new Date(tradeMs).toISOString() : nowIso;

  if (
    streamName.endsWith('@trade') ||
    streamName.endsWith('@aggTrade') ||
    eventType === 'trade' ||
    eventType === 'aggTrade'
  ) {
    const tradePrice = positiveDecimalString(data.p);
    if (!tradePrice) {
      return null;
    }
    return {
      hasTradePrice: true,
      quotePatch: {
        instrumentId,
        symbol: canonicalSymbol,
        lastPrice: tradePrice,
        sourceTime,
        receivedAt: nowIso,
        quality: 'FRESH',
      },
    };
  }

  if (streamName.includes('@markPrice') || eventType === 'markPriceUpdate') {
    const markPrice = positiveDecimalString(data.p);
    if (!markPrice) {
      return null;
    }
    const indexPrice = positiveDecimalString(data.i);
    const fundingRate = typeof data.r === 'string' && data.r.trim() ? data.r.trim() : null;
    const quotePatch: Partial<LiveQuoteSnapshot> = {
      instrumentId,
      symbol: canonicalSymbol,
      markPrice,
      sourceTime,
      receivedAt: nowIso,
      quality: 'FRESH',
    };
    if (indexPrice) {
      quotePatch.indexPrice = indexPrice;
    }
    if (fundingRate) {
      quotePatch.fundingRate = fundingRate;
    }
    return {
      hasTradePrice: false,
      quotePatch,
    };
  }

  if (
    streamName.endsWith('@bookTicker') ||
    (typeof data.b === 'string' && typeof data.a === 'string')
  ) {
    const bidPrice = positiveDecimalString(data.b);
    const askPrice = positiveDecimalString(data.a);
    if (!bidPrice) {
      return null;
    }
    return {
      hasTradePrice: false,
      quotePatch: {
        instrumentId,
        symbol: canonicalSymbol,
        bid: bidPrice,
        ask: askPrice ?? bidPrice,
        sourceTime,
        receivedAt: nowIso,
        quality: 'FRESH',
      },
    };
  }

  return null;
}

function sanitizeQuoteSnapshotPrice(
  snapshot: Partial<LiveQuoteSnapshot>
): Partial<LiveQuoteSnapshot> {
  if (typeof snapshot.lastPrice === 'string') {
    const lastNum = Number(snapshot.lastPrice);
    if (!Number.isFinite(lastNum) || lastNum <= 0) {
      const cleaned = { ...snapshot };
      delete cleaned.lastPrice;
      return cleaned;
    }
  }
  return snapshot;
}

/**
 * Tekil market SSE stream (`/api/v1/market/stream`) aboneliğini ve canlı `@bookTicker`
 * WebSocket tick akışını yönetir; gelen kareleri hem quote önbelleğine hem de açık
 * mum serilerine anlık (sub-second) olarak işler.
 */
export function useLiveMarketQuoteStream({
  enabled,
  instrumentId,
  symbol,
}: {
  enabled: boolean;
  instrumentId: string | null | undefined;
  symbol?: string | null | undefined;
}) {
  const queryClient = useQueryClient();
  const normalizedId = instrumentId?.trim() || null;
  const [directWsLive, setDirectWsLive] = useState(false);
  const [lastWsTickAt, setLastWsTickAt] = useState<number | null>(null);
  const isTestEnv = Boolean(
    import.meta.env && (import.meta.env.MODE === 'test' || import.meta.env.VITEST)
  );
  const canonicalSymbol = useMemo(() => {
    const explicit = symbol?.trim().toUpperCase();
    if (explicit && /^[A-Z0-9]{2,20}$/.test(explicit)) {
      return explicit;
    }
    const resolved = resolveCanonicalSymbol(normalizedId);
    return resolved && /^[A-Z0-9]{2,20}$/.test(resolved) ? resolved : null;
  }, [normalizedId, symbol]);

  const resyncQueryKeys = useMemo(
    () => (enabled && normalizedId ? [queryKeys.market.quote(normalizedId)] : []),
    [enabled, normalizedId]
  );

  const applyIncomingTick = useCallback(
    (rawParsed: Partial<LiveQuoteSnapshot>, updateCandles = true) => {
      if (!normalizedId) {
        return;
      }
      const parsed = sanitizeQuoteSnapshotPrice(rawParsed);
      const tickInstrument = parsed.instrumentId ?? parsed.symbol;
      if (
        tickInstrument &&
        !instrumentsMatch(tickInstrument, normalizedId) &&
        !(canonicalSymbol && instrumentsMatch(tickInstrument, canonicalSymbol))
      ) {
        return;
      }
      if (!parsed.lastPrice && !parsed.markPrice && !parsed.bid && !parsed.ask) {
        return;
      }
      let nextSnapshot: LiveQuoteSnapshot | undefined;
      let prevLastPrice: string | null | undefined;
      queryClient.setQueryData<LiveQuoteSnapshot>(
        queryKeys.market.quote(normalizedId),
        (prev) => {
          prevLastPrice = prev?.lastPrice;
          nextSnapshot = mergeQuoteTick(prev, {
            ...parsed,
            instrumentId: prev?.instrumentId ?? parsed.instrumentId ?? normalizedId,
            symbol: prev?.symbol ?? parsed.symbol ?? canonicalSymbol ?? undefined,
          });
          return nextSnapshot;
        }
      );
      if (
        updateCandles &&
        nextSnapshot?.lastPrice &&
        (Boolean(parsed.lastPrice) || nextSnapshot.lastPrice !== prevLastPrice)
      ) {
        queryClient.setQueriesData<CandleSeriesResponse>(
          { queryKey: ['market', 'candles', normalizedId] },
          (prev) => mergeLiveSnapshotIntoCandles(prev, nextSnapshot)
        );
      }
    },
    [canonicalSymbol, normalizedId, queryClient]
  );

  const applyTickRef = useRef(applyIncomingTick);
  useEffect(() => {
    applyTickRef.current = applyIncomingTick;
  }, [applyIncomingTick]);

  const onAcceptedEvent = useCallback(
    (event: { event: string; data: string }) => {
      if (!normalizedId || event.event !== 'price.tick' || !event.data) {
        return;
      }
      try {
        const parsed = JSON.parse(event.data) as Partial<LiveQuoteSnapshot>;
        applyTickRef.current(parsed, true);
      } catch {
        // Geçersiz JSON karesini yoksay; SSE sequence guard / REST yedek döngüsü tutarlılığı korur.
      }
    },
    [normalizedId]
  );

  useEffect(() => {
    if (
      !enabled ||
      !normalizedId ||
      !canonicalSymbol ||
      isTestEnv ||
      typeof window === 'undefined' ||
      typeof WebSocket === 'undefined'
    ) {
      setDirectWsLive(false);
      return;
    }

    let closed = false;
    let socket: WebSocket | null = null;
    let lastPushedAt = 0;
    let pendingPayload: Partial<LiveQuoteSnapshot> | null = null;
    let pendingHasTrade = false;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    const pushTick = (payload: Partial<LiveQuoteSnapshot>, hasTradePrice: boolean) => {
      const now = Date.now();
      lastPushedAt = now;
      setLastWsTickAt(now);
      applyTickRef.current(payload, hasTradePrice);
    };

    const flushPending = () => {
      flushTimer = null;
      if (closed || !pendingPayload) {
        return;
      }
      const next = pendingPayload;
      const shouldUpdateCandles = pendingHasTrade;
      pendingPayload = null;
      pendingHasTrade = false;
      pushTick(next, shouldUpdateCandles);
    };

    try {
      const streamSym = canonicalSymbol.toLowerCase();
      socket = new WebSocket(
        `wss://fstream.binance.com/stream?streams=${streamSym}@trade/${streamSym}@aggTrade/${streamSym}@bookTicker/${streamSym}@markPrice@1s`
      );
      socket.onopen = () => {
        if (!closed) {
          setDirectWsLive(true);
        }
      };
      socket.onmessage = (msg) => {
        if (closed || typeof msg.data !== 'string') {
          return;
        }
        const parsedTick = parseBinanceCombinedStreamFrame(
          msg.data,
          normalizedId,
          canonicalSymbol
        );
        if (!parsedTick) {
          return;
        }

        const elapsed = Date.now() - lastPushedAt;
        if (elapsed >= DIRECT_WS_MIN_INTERVAL_MS) {
          if (flushTimer) {
            clearTimeout(flushTimer);
            flushTimer = null;
          }
          const combined = pendingPayload
            ? { ...pendingPayload, ...parsedTick.quotePatch }
            : parsedTick.quotePatch;
          const hasTrade = pendingHasTrade || parsedTick.hasTradePrice;
          pendingPayload = null;
          pendingHasTrade = false;
          pushTick(combined, hasTrade);
        } else {
          pendingPayload = pendingPayload
            ? { ...pendingPayload, ...parsedTick.quotePatch }
            : parsedTick.quotePatch;
          pendingHasTrade = pendingHasTrade || parsedTick.hasTradePrice;
          if (!flushTimer) {
            flushTimer = setTimeout(flushPending, DIRECT_WS_MIN_INTERVAL_MS - elapsed);
          }
        }
      };
      socket.onerror = () => {
        if (!closed) {
          setDirectWsLive(false);
        }
      };
      socket.onclose = () => {
        if (!closed) {
          setDirectWsLive(false);
        }
      };
    } catch {
      setDirectWsLive(false);
    }

    return () => {
      closed = true;
      setDirectWsLive(false);
      if (flushTimer) {
        clearTimeout(flushTimer);
      }
      if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
        try {
          socket.close();
        } catch {
          // Kapanış hatalarını yut
        }
      }
    };
  }, [canonicalSymbol, enabled, isTestEnv, normalizedId]);

  const sseStream = useManagedSseStream({
    enabled: Boolean(enabled && normalizedId && (isTestEnv || !directWsLive)),
    path: normalizedId ? `/market/stream?instrumentId=${encodeURIComponent(normalizedId)}` : null,
    resyncQueryKeys,
    onAcceptedEvent,
  });

  return {
    status: directWsLive ? 'LIVE' : sseStream.status,
    lastHeartbeatAt: directWsLive ? lastWsTickAt : sseStream.lastHeartbeatAt,
  };
}

/**
 * Canlı anlık fiyat (snapshot/SSE) verisini aktif mum serisinin son barına uygular.
 * Tarihsel boşlukları sentetik olarak doldurmaz; yalnızca mevcut açık barı günceller
 * veya `FRESH` canlı akışta tam bir sonraki komşu zaman dilimine geçtiyse yeni bar açar.
 */
function latestSnapshotIso(snapshot: MarketSnapshot, fallback: string): string {
  const srcMs = snapshot.sourceTime ? Date.parse(snapshot.sourceTime) : NaN;
  const recMs = snapshot.receivedAt ? Date.parse(snapshot.receivedAt) : NaN;
  if (Number.isFinite(srcMs) && Number.isFinite(recMs)) {
    return srcMs >= recMs ? snapshot.sourceTime : snapshot.receivedAt;
  }
  if (Number.isFinite(srcMs)) return snapshot.sourceTime;
  if (Number.isFinite(recMs)) return snapshot.receivedAt;
  return fallback;
}

export function mergeLiveSnapshotIntoCandles(
  series: CandleSeriesResponse | undefined,
  snapshot: MarketSnapshot | undefined
): CandleSeriesResponse | undefined {
  if (!series || !snapshot || series.bars.length === 0) {
    return series;
  }

  const seriesInstrument = series.symbol || series.instrumentId;
  const snapshotInstrument = snapshot.symbol || snapshot.instrumentId;
  if (!instrumentsMatch(seriesInstrument, snapshotInstrument)) {
    return series;
  }

  const lastPrice = snapshot.lastPrice;
  if (typeof lastPrice !== 'string' || !lastPrice) {
    return series;
  }

  const price = Number(lastPrice);
  if (!Number.isFinite(price) || price <= 0) {
    return series;
  }

  const snapshotTimeMs = Date.parse(snapshot.sourceTime || snapshot.receivedAt);
  const lastBar = series.bars[series.bars.length - 1];
  const lastOpenMs = Date.parse(lastBar.openTime);
  const snapBucket = computeCandleBucketBounds(series.interval, snapshotTimeMs);
  const lastBucket = computeCandleBucketBounds(series.interval, lastOpenMs);
  if (!snapBucket || !lastBucket) {
    return series;
  }

  const bucketOpenMs = snapBucket.openMs;
  if (bucketOpenMs < lastOpenMs) {
    return series;
  }

  if (bucketOpenMs === lastOpenMs) {
    const prevHigh = Number(lastBar.high);
    const prevLow = Number(lastBar.low);
    const nextHigh =
      Number.isFinite(prevHigh) && price <= prevHigh ? lastBar.high : lastPrice;
    const nextLow = Number.isFinite(prevLow) && price >= prevLow ? lastBar.low : lastPrice;
    const nextClose = lastPrice;

    if (
      lastBar.close === nextClose &&
      lastBar.high === nextHigh &&
      lastBar.low === nextLow
    ) {
      return series;
    }

    const updatedBar: CandleBar = {
      ...lastBar,
      high: nextHigh,
      low: nextLow,
      close: nextClose,
    };
    return {
      ...series,
      asOf: latestSnapshotIso(snapshot, series.asOf),
      bars: [...series.bars.slice(0, -1), updatedBar],
    };
  }

  // Çoklu bar boşluğu varsa sentetik bar üretme; REST /candles yenilemesinin tamamlamasını bekle.
  const expectedNextOpenMs = lastBucket.closeMs + 1;
  if (bucketOpenMs !== expectedNextOpenMs || snapshot.quality !== 'FRESH') {
    return series;
  }

  const completedPrevBar: CandleBar = {
    ...lastBar,
    isComplete: true,
  };
  const nextOpenBar: CandleBar = {
    openTime: new Date(bucketOpenMs).toISOString(),
    closeTime: new Date(snapBucket.closeMs).toISOString(),
    open: lastPrice,
    high: lastPrice,
    low: lastPrice,
    close: lastPrice,
    volume: '0',
    isComplete: false,
  };

  return {
    ...series,
    asOf: latestSnapshotIso(snapshot, series.asOf),
    bars: [...series.bars.slice(0, -1), completedPrevBar, nextOpenBar],
  };
}

/**
 * Periyodik REST `/candles` yanıtı gelirken canlı ticklerin biriktirdiği
 * son mumun high/low fitillerini ve yeni dakika açılışını korur.
 */
export function reconcileIncomingCandles(
  prev: CandleSeriesResponse | undefined,
  next: CandleSeriesResponse
): CandleSeriesResponse {
  if (!prev || prev.bars.length === 0 || next.bars.length === 0) {
    return next;
  }
  if (
    prev.interval !== next.interval ||
    !instrumentsMatch(prev.symbol || prev.instrumentId, next.symbol || next.instrumentId)
  ) {
    return next;
  }
  const intervalMs = INTERVAL_MS[next.interval];
  if (!intervalMs) {
    return next;
  }

  const prevLast = prev.bars[prev.bars.length - 1];
  const nextLast = next.bars[next.bars.length - 1];
  const prevLastOpenMs = Date.parse(prevLast.openTime);
  const nextLastOpenMs = Date.parse(nextLast.openTime);
  if (!Number.isFinite(prevLastOpenMs) || !Number.isFinite(nextLastOpenMs)) {
    return next;
  }

  if (prevLastOpenMs === nextLastOpenMs) {
    const pHigh = Number(prevLast.high);
    const nHigh = Number(nextLast.high);
    const pLow = Number(prevLast.low);
    const nLow = Number(nextLast.low);
    const prevAsOfMs = Date.parse(prev.asOf);
    const nextAsOfMs = Date.parse(next.asOf);
    const preferPrevClose =
      Number.isFinite(prevAsOfMs) && Number.isFinite(nextAsOfMs) && prevAsOfMs >= nextAsOfMs - 3_000;

    const mergedBar: CandleBar = {
      ...nextLast,
      high:
        Number.isFinite(pHigh) && (!Number.isFinite(nHigh) || pHigh > nHigh)
          ? prevLast.high
          : nextLast.high,
      low:
        Number.isFinite(pLow) && (!Number.isFinite(nLow) || pLow < nLow)
          ? prevLast.low
          : nextLast.low,
      close: preferPrevClose ? prevLast.close : nextLast.close,
    };
    return {
      ...next,
      asOf: preferPrevClose ? prev.asOf : next.asOf,
      bars: [...next.bars.slice(0, -1), mergedBar],
    };
  }

  const nextLastBucket = computeCandleBucketBounds(next.interval, nextLastOpenMs);
  if (nextLastBucket && prevLastOpenMs === nextLastBucket.closeMs + 1) {
    const completedNextLast: CandleBar = { ...nextLast, isComplete: true };
    return {
      ...next,
      asOf: prev.asOf,
      bars: [...next.bars.slice(0, -1), completedNextLast, prevLast],
    };
  }

  return next;
}

export interface ChartRenderMeta {
  seriesKey: string;
  seriesInstance: unknown;
  firstTime: number;
  lastTime: number;
  length: number;
}

/**
 * Grafik serisinin baştan `setData` yerine O(1) `.update(...)` ile güncellenip güncellenemeyeceğini belirler.
 */
export function classifyChartSeriesUpdate(
  prev: ChartRenderMeta | null,
  seriesKey: string,
  seriesInstance: unknown,
  firstTime: number,
  prevLastTime: number | null,
  lastTime: number,
  length: number
): { mode: 'update-last' | 'append-one' | 'reset'; nextMeta: ChartRenderMeta } {
  const nextMeta: ChartRenderMeta = {
    seriesKey,
    seriesInstance,
    firstTime,
    lastTime,
    length,
  };

  const isSameSeries =
    prev !== null &&
    prev.seriesKey === seriesKey &&
    prev.seriesInstance === seriesInstance &&
    prev.firstTime === firstTime;

  if (isSameSeries && prev.length === length && prev.lastTime === lastTime) {
    return { mode: 'update-last', nextMeta };
  }

  if (
    isSameSeries &&
    prev.length + 1 === length &&
    length >= 2 &&
    prevLastTime !== null &&
    prevLastTime === prev.lastTime
  ) {
    return { mode: 'append-one', nextMeta };
  }

  return { mode: 'reset', nextMeta };
}
