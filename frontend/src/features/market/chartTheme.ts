import { ColorType, CrosshairMode, type ChartOptions, type DeepPartial, type TickMarkType, type Time } from 'lightweight-charts';
import { formatChartCrosshairTime, formatChartTickMark } from './chartTime';
import type { CandleInterval } from '@/shared/contracts/types';
import type { TimezonePreference } from '@/shared/formatting/formatters';

export type ChartStyle = 'CANDLE' | 'VOLUME_CANDLE' | 'AREA';
export type ChartTimeframe = CandleInterval | '1y';

export const CHART_COLORS = {
  up: '#16a34a',
  upBorder: '#15803d',
  upFillSoft: 'rgba(22, 163, 74, 0.45)',
  upFillStrong: '#16a34a',
  down: '#dc2626',
  downBorder: '#b91c1c',
  downFillSoft: 'rgba(220, 38, 38, 0.45)',
  downFillStrong: '#dc2626',
  areaLine: '#16a34a',
  areaTop: 'rgba(22, 163, 74, 0.16)',
  areaBottom: 'rgba(22, 163, 74, 0.0)',
  volumeUp: 'rgba(22, 163, 74, 0.36)',
  volumeUpHigh: 'rgba(22, 163, 74, 0.68)',
  volumeDown: 'rgba(220, 38, 38, 0.36)',
  volumeDownHigh: 'rgba(220, 38, 38, 0.68)',
  ma7: '#d97706',
  ma25: '#7c3aed',
} as const;

const VALID_TIMEFRAMES: readonly ChartTimeframe[] = ['1m', '5m', '15m', '1h', '4h', '1d', '1y'];
const ONE_YEAR_MS = 365 * 86_400_000;

export function parseChartTimeframe(raw: string | null | undefined): ChartTimeframe {
  if (raw && (VALID_TIMEFRAMES as readonly string[]).includes(raw)) {
    return raw as ChartTimeframe;
  }
  return '15m';
}

export interface ResolvedCandleRequest {
  interval: CandleInterval;
  limit: number;
  startTime?: number;
  cacheTag: string;
}

export function resolveCandleRequestParams(
  timeframe: ChartTimeframe,
  defaultLimit = 120,
  nowMs = Date.now(),
): ResolvedCandleRequest {
  if (timeframe === '1y') {
    const startTime = Math.floor((nowMs - ONE_YEAR_MS) / 3_600_000) * 3_600_000;
    return {
      interval: '1d',
      limit: 370,
      startTime,
      cacheTag: '1y',
    };
  }
  return {
    interval: timeframe,
    limit: defaultLimit,
    cacheTag: timeframe,
  };
}

export function intervalToSeconds(interval: ChartTimeframe): number {
  switch (interval) {
    case '1m':
      return 60;
    case '5m':
      return 300;
    case '15m':
      return 900;
    case '1h':
      return 3600;
    case '4h':
      return 14400;
    case '1d':
    case '1y':
      return 86400;
    default:
      return 900;
  }
}

export function getChartStyleTitle(style: ChartStyle): string {
  switch (style) {
    case 'CANDLE':
      return 'Mum Grafiği';
    case 'VOLUME_CANDLE':
      return 'Hacimli Mum Grafiği';
    case 'AREA':
      return 'Alan Grafiği';
  }
}

export function computeAverageVolume(bars: readonly { volume: number }[]): number {
  if (bars.length === 0) return 0;
  let total = 0;
  let count = 0;
  for (const b of bars) {
    if (Number.isFinite(b.volume) && b.volume > 0) {
      total += b.volume;
      count += 1;
    }
  }
  return count > 0 ? total / count : 0;
}

export function volumeBarColor(
  bar: { open: number; close: number; volume: number },
  avgVolume: number,
): string {
  const isUp = bar.close >= bar.open;
  const isHigh = avgVolume > 0 && bar.volume >= avgVolume * 1.45;
  if (isUp) {
    return isHigh ? CHART_COLORS.volumeUpHigh : CHART_COLORS.volumeUp;
  }
  return isHigh ? CHART_COLORS.volumeDownHigh : CHART_COLORS.volumeDown;
}

export function createCryptoLabChartOptions(params: {
  width: number;
  height: number;
  timezone: TimezonePreference;
  showVolume: boolean;
  isDark?: boolean;
}): DeepPartial<ChartOptions> {
  const { width, height, timezone, showVolume, isDark = false } = params;
  return {
    width,
    height,
    layout: {
      background: { type: ColorType.Solid, color: isDark ? '#121418' : '#ffffff' },
      textColor: isDark ? '#a1a7b3' : '#525252',
      fontFamily: 'JetBrains Mono, monospace',
      fontSize: 11,
      attributionLogo: false,
    },
    grid: {
      vertLines: { color: isDark ? '#1d2028' : '#f5f5f5' },
      horzLines: { color: isDark ? '#1d2028' : '#f5f5f5' },
    },
    crosshair: {
      mode: CrosshairMode.Normal,
    },
    localization: {
      timeFormatter: (time: Time) => formatChartCrosshairTime(time, timezone),
    },
    rightPriceScale: {
      borderColor: isDark ? '#272b34' : '#e5e5e5',
      scaleMargins: {
        top: 0.08,
        bottom: showVolume ? 0.24 : 0.08,
      },
    },
    timeScale: {
      borderColor: isDark ? '#272b34' : '#e5e5e5',
      timeVisible: true,
      secondsVisible: false,
      tickMarkFormatter: (time: Time, tickMarkType: TickMarkType) =>
        formatChartTickMark(time, tickMarkType, timezone),
    },
  };
}
