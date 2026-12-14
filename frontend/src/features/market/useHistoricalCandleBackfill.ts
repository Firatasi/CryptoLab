import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CandleBar, CandleInterval, CandleSeriesResponse } from '@/shared/contracts/types';
import { marketApi } from './api';

const MAX_BACKFILLED_BARS_PER_SCOPE = 5_000;
const MAX_CACHED_SCOPES = 8;
const BACKFILL_PAGE_LIMIT = 900;

interface HistoricalScopeState {
  olderBars: CandleBar[];
  exhausted: boolean;
}

/**
 * Geçmiş mumları birleştirirken canlı (en güncel) serideki mumları korur ve openTime'a göre tekilleştirip sıralar.
 */
export function mergeHistoricalAndLiveCandles(
  olderBars: readonly CandleBar[],
  liveSeries: CandleSeriesResponse | undefined,
): CandleSeriesResponse | undefined {
  if (!liveSeries) return liveSeries;
  if (olderBars.length === 0) return liveSeries;

  const byOpenMs = new Map<number, CandleBar>();
  for (const bar of olderBars) {
    const ms = Date.parse(bar.openTime);
    if (Number.isFinite(ms)) {
      byOpenMs.set(ms, bar);
    }
  }
  for (const bar of liveSeries.bars) {
    const ms = Date.parse(bar.openTime);
    if (Number.isFinite(ms)) {
      byOpenMs.set(ms, bar);
    }
  }

  const mergedBars = Array.from(byOpenMs.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, bar]) => bar);

  return {
    ...liveSeries,
    bars: mergedBars,
  };
}

/**
 * Kullanıcı grafiği sola kaydırdıkça `endTime` üzerinden geriye dönük gerçek Binance mumlarını
 * sayfa sayfa (900'lük bloklar hâlinde) çeker ve canlı seriye dokunmadan sol tarafa ekler.
 */
export function useHistoricalCandleBackfill({
  instrumentId,
  interval,
  liveSeries,
}: {
  instrumentId: string | null | undefined;
  interval: CandleInterval;
  liveSeries: CandleSeriesResponse | undefined;
}) {
  const scopeKey = instrumentId ? `${instrumentId.toUpperCase()}:${interval}` : '';
  const [scopes, setScopes] = useState<Record<string, HistoricalScopeState>>({});
  const [loadingScope, setLoadingScope] = useState<string | null>(null);

  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const loadingRef = useRef(false);
  const scopesRef = useRef(scopes);
  scopesRef.current = scopes;

  const currentScope = scopeKey ? scopes[scopeKey] : undefined;

  const mergedSeries = useMemo(
    () => mergeHistoricalAndLiveCandles(currentScope?.olderBars ?? [], liveSeries),
    [currentScope?.olderBars, liveSeries],
  );

  const oldestOpenMs = useMemo(() => {
    const bars = mergedSeries?.bars;
    if (!bars || bars.length === 0) return null;
    const ms = Date.parse(bars[0].openTime);
    return Number.isFinite(ms) ? ms : null;
  }, [mergedSeries]);

  const totalBarCount = mergedSeries?.bars.length ?? 0;
  const hasMoreHistory = Boolean(
    scopeKey &&
      totalBarCount > 0 &&
      !currentScope?.exhausted &&
      totalBarCount < MAX_BACKFILLED_BARS_PER_SCOPE,
  );

  useEffect(() => {
    loadingRef.current = false;
    setLoadingScope(null);
  }, [scopeKey]);

  const loadMoreHistory = useCallback(async () => {
    const targetScope = scopeKeyRef.current;
    const targetInstrument = instrumentId?.trim();
    if (!targetScope || !targetInstrument || loadingRef.current) return;

    const scopeState = scopesRef.current[targetScope];
    if (scopeState?.exhausted || oldestOpenMs === null) return;
    if (totalBarCount >= MAX_BACKFILLED_BARS_PER_SCOPE) return;

    loadingRef.current = true;
    setLoadingScope(targetScope);
    try {
      const response = await marketApi.getCandles({
        instrumentId: targetInstrument,
        interval,
        limit: BACKFILL_PAGE_LIMIT,
        endTime: Math.max(1, oldestOpenMs - 1),
      });
      if (scopeKeyRef.current !== targetScope) {
        return;
      }

      const strictlyOlder = response.bars.filter((bar) => {
        const ms = Date.parse(bar.openTime);
        return Number.isFinite(ms) && ms < oldestOpenMs;
      });

      setScopes((prev) => {
        const existing = prev[targetScope] ?? { olderBars: [], exhausted: false };
        if (strictlyOlder.length === 0) {
          return {
            ...prev,
            [targetScope]: {
              olderBars: existing.olderBars,
              exhausted: true,
            },
          };
        }

        const dedupedMap = new Map<number, CandleBar>();
        for (const bar of [...strictlyOlder, ...existing.olderBars]) {
          const ms = Date.parse(bar.openTime);
          if (Number.isFinite(ms)) {
            dedupedMap.set(ms, bar);
          }
        }
        const nextOlder = Array.from(dedupedMap.entries())
          .sort((a, b) => a[0] - b[0])
          .map(([, bar]) => bar);

        const nextState: Record<string, HistoricalScopeState> = {
          ...prev,
          [targetScope]: {
            olderBars: nextOlder,
            exhausted:
              strictlyOlder.length < 50 || nextOlder.length >= MAX_BACKFILLED_BARS_PER_SCOPE,
          },
        };

        const keys = Object.keys(nextState);
        if (keys.length > MAX_CACHED_SCOPES) {
          const toDrop = keys.filter((k) => k !== targetScope).slice(0, keys.length - MAX_CACHED_SCOPES);
          for (const key of toDrop) {
            delete nextState[key];
          }
        }
        return nextState;
      });
    } catch {
      // Geçici ağ veya hız limiti hatasında kullanıcı tekrar sola kaydırınca yeniden deneyebilir
    } finally {
      if (scopeKeyRef.current === targetScope) {
        loadingRef.current = false;
        setLoadingScope(null);
      }
    }
  }, [instrumentId, interval, oldestOpenMs, totalBarCount]);

  return {
    series: mergedSeries,
    hasMoreHistory,
    loadingHistory: loadingScope === scopeKey && loadingScope !== null,
    loadMoreHistory,
  };
}
