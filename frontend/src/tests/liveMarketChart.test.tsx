import type { Time } from 'lightweight-charts';
import { describe, expect, it } from 'vitest';
import { formatChartCrosshairTime, formatChartTickMark } from '@/features/market/CandleChart';
import {
  classifyChartSeriesUpdate,
  mergeLiveSnapshotIntoCandles,
  parseBinanceCombinedStreamFrame,
  reconcileIncomingCandles,
} from '@/features/market/liveMarketStream';
import type { CandleSeriesResponse, MarketSnapshot } from '@/shared/contracts/types';

function makeSeries(interval: CandleSeriesResponse['interval'] = '1m'): CandleSeriesResponse {
  return {
    instrumentId: 'BTCUSDT',
    symbol: 'BTCUSDT',
    interval,
    asOf: '2026-11-14T00:13:20.000Z',
    quality: 'FRESH',
    gapCount: 0,
    bars: [
      {
        openTime: '2026-11-14T00:12:00.000Z',
        closeTime: '2026-11-14T00:12:59.999Z',
        open: '90000.00',
        high: '90100.00',
        low: '89950.00',
        close: '90050.00',
        volume: '12.5',
        isComplete: true,
      },
      {
        openTime: '2026-11-14T00:13:00.000Z',
        closeTime: '2026-11-14T00:13:59.999Z',
        open: '90050.00',
        high: '90120.00',
        low: '90020.00',
        close: '90080.00',
        volume: '4.2',
        isComplete: false,
      },
    ],
  };
}

function makeSnapshot(overrides: Partial<MarketSnapshot> = {}): MarketSnapshot {
  return {
    instrumentId: 'BTCUSDT',
    symbol: 'BTCUSDT',
    markPrice: '90150.00',
    lastPrice: '90155.00',
    bid: '90154.00',
    ask: '90156.00',
    sourceTime: '2026-11-14T00:13:45.000Z',
    receivedAt: '2026-11-14T00:13:45.100Z',
    sequence: 101,
    quality: 'FRESH',
    ...overrides,
  };
}

describe('liveMarketStream & chart timezone formatting', () => {
  it('updates current open candle close/high/low from live snapshot without altering history', () => {
    const base = makeSeries('1m');
    const merged = mergeLiveSnapshotIntoCandles(base, makeSnapshot());

    expect(merged).toBeDefined();
    expect(merged?.bars).toHaveLength(2);
    expect(merged?.bars[1].close).toBe('90155.00');
    expect(merged?.bars[1].high).toBe('90155.00');
    expect(merged?.bars[1].low).toBe('90020.00');

    const retraced = mergeLiveSnapshotIntoCandles(
      merged,
      makeSnapshot({ lastPrice: '90010.00', sourceTime: '2026-11-14T00:13:50.000Z' })
    );
    expect(retraced?.bars[1].high).toBe('90155.00');
    expect(retraced?.bars[1].low).toBe('90010.00');
    expect(retraced?.bars[1].close).toBe('90010.00');
  });

  it('opens strictly the next contiguous bucket on fresh rollover and refuses multi-bar gaps', () => {
    const base = makeSeries('1m');
    const nextMinute = mergeLiveSnapshotIntoCandles(
      base,
      makeSnapshot({
        lastPrice: '90210.50',
        sourceTime: '2026-11-14T00:14:02.000Z',
        quality: 'FRESH',
      })
    );

    expect(nextMinute?.bars).toHaveLength(3);
    expect(nextMinute?.bars[1].isComplete).toBe(true);
    expect(nextMinute?.bars[2]).toMatchObject({
      openTime: '2026-11-14T00:14:00.000Z',
      open: '90210.50',
      high: '90210.50',
      low: '90210.50',
      close: '90210.50',
      isComplete: false,
    });

    const multiBarGap = mergeLiveSnapshotIntoCandles(
      base,
      makeSnapshot({
        lastPrice: '90500.00',
        sourceTime: '2026-11-14T00:16:05.000Z',
        quality: 'FRESH',
      })
    );
    expect(multiBarGap).toBe(base);
  });

  it('formats chart crosshair and tick marks in Europe/Istanbul (TSI UTC+3) vs UTC', () => {
    const utcTimestamp = Math.floor(Date.parse('2026-11-14T00:13:00.000Z') / 1000) as Time;

    const istCrosshair = formatChartCrosshairTime(utcTimestamp, 'Europe/Istanbul');
    const utcCrosshair = formatChartCrosshairTime(utcTimestamp, 'UTC');
    expect(istCrosshair).toContain('03:13');
    expect(utcCrosshair).toContain('00:13');

    const istTick = formatChartTickMark(utcTimestamp, 3, 'Europe/Istanbul');
    const utcTick = formatChartTickMark(utcTimestamp, 3, 'UTC');
    expect(istTick).toContain('03:13');
    expect(utcTick).toContain('00:13');
  });

  it('classifies chart series updates into O(1) update-last, append-one, or full reset on key/instance change', () => {
    const seriesA = { id: 'candle-series-a' };
    const seriesB = { id: 'candle-series-b' };

    const initial = classifyChartSeriesUpdate(null, 'BTCUSDT:1m:CANDLE', seriesA, 100, 160, 220, 3);
    expect(initial.mode).toBe('reset');

    const tickSameBar = classifyChartSeriesUpdate(
      initial.nextMeta,
      'BTCUSDT:1m:CANDLE',
      seriesA,
      100,
      160,
      220,
      3
    );
    expect(tickSameBar.mode).toBe('update-last');

    const rolledBar = classifyChartSeriesUpdate(
      tickSameBar.nextMeta,
      'BTCUSDT:1m:CANDLE',
      seriesA,
      100,
      220,
      280,
      4
    );
    expect(rolledBar.mode).toBe('append-one');

    const switchedSymbol = classifyChartSeriesUpdate(
      rolledBar.nextMeta,
      'ETHUSDT:1m:CANDLE',
      seriesA,
      100,
      220,
      280,
      4
    );
    expect(switchedSymbol.mode).toBe('reset');

    const recreatedInstance = classifyChartSeriesUpdate(
      rolledBar.nextMeta,
      'BTCUSDT:1m:CANDLE',
      seriesB,
      100,
      220,
      280,
      4
    );
    expect(recreatedInstance.mode).toBe('reset');
  });

  it('matches canonical UUID candle series with symbol-keyed live ticks and preserves intrabar wicks across REST refetches', () => {
    const uuidSeries: CandleSeriesResponse = {
      ...makeSeries('1m'),
      instrumentId: '11111111-1111-4111-8111-111111111111',
      symbol: '',
    };

    const tickUpdated = mergeLiveSnapshotIntoCandles(
      uuidSeries,
      makeSnapshot({
        instrumentId: 'BTCUSDT',
        symbol: 'BTCUSDT',
        lastPrice: '90240.00',
        sourceTime: '2026-11-14T00:13:52.000Z',
      })
    );

    expect(tickUpdated?.bars[1].high).toBe('90240.00');
    expect(tickUpdated?.bars[1].close).toBe('90240.00');

    const olderRestResponse: CandleSeriesResponse = {
      ...uuidSeries,
      asOf: '2026-11-14T00:13:50.000Z',
      bars: [
        uuidSeries.bars[0],
        {
          ...uuidSeries.bars[1],
          high: '90180.00',
          close: '90160.00',
        },
      ],
    };

    const reconciled = reconcileIncomingCandles(tickUpdated, olderRestResponse);
    expect(reconciled.bars[1].high).toBe('90240.00');
    expect(reconciled.bars[1].close).toBe('90240.00');
  });

  it('parses Binance @aggTrade, @bookTicker, and @markPrice@1s frames independently without cross-overwriting', () => {
    const agg = parseBinanceCombinedStreamFrame(
      JSON.stringify({
        stream: 'btcusdt@aggTrade',
        data: { e: 'aggTrade', s: 'BTCUSDT', p: '47088.50', E: 1797262700000 },
      }),
      'BTCUSDT',
      'BTCUSDT',
      '2026-12-14T15:38:20.000Z'
    );
    expect(agg?.hasTradePrice).toBe(true);
    expect(agg?.quotePatch).toMatchObject({
      lastPrice: '47088.50',
      quality: 'FRESH',
    });
    expect(agg?.quotePatch.markPrice).toBeUndefined();
    expect(agg?.quotePatch.bid).toBeUndefined();

    const trade = parseBinanceCombinedStreamFrame(
      JSON.stringify({
        stream: 'btcusdt@trade',
        data: { e: 'trade', s: 'BTCUSDT', p: '47106.50', E: 1797264738493 },
      }),
      'BTCUSDT',
      'BTCUSDT',
      '2026-12-14T16:12:18.000Z'
    );
    expect(trade?.hasTradePrice).toBe(true);
    expect(trade?.quotePatch.lastPrice).toBe('47106.50');

    const book = parseBinanceCombinedStreamFrame(
      JSON.stringify({
        stream: 'btcusdt@bookTicker',
        data: { s: 'BTCUSDT', b: '47085.00', a: '47085.10', E: 1797262700100 },
      }),
      'BTCUSDT',
      'BTCUSDT',
      '2026-12-14T15:38:20.100Z'
    );
    expect(book?.hasTradePrice).toBe(false);
    expect(book?.quotePatch).toMatchObject({
      bid: '47085.00',
      ask: '47085.10',
    });
    expect(book?.quotePatch.lastPrice).toBeUndefined();
    expect(book?.quotePatch.markPrice).toBeUndefined();

    const mark = parseBinanceCombinedStreamFrame(
      JSON.stringify({
        stream: 'btcusdt@markPrice@1s',
        data: { e: 'markPriceUpdate', s: 'BTCUSDT', p: '47091.20', i: '47110.00', r: '0.00002500', E: 1797262701000 },
      }),
      'BTCUSDT',
      'BTCUSDT',
      '2026-12-14T15:38:21.000Z'
    );
    expect(mark?.hasTradePrice).toBe(false);
    expect(mark?.quotePatch).toMatchObject({
      markPrice: '47091.20',
      indexPrice: '47110.00',
      fundingRate: '0.00002500',
    });
    expect(mark?.quotePatch.lastPrice).toBeUndefined();
    expect(mark?.quotePatch.bid).toBeUndefined();
  });
});
