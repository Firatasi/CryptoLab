import { ColorType, CrosshairMode, type ChartOptions, type DeepPartial, type TickMarkType, type Time } from 'lightweight-charts';
import { formatChartCrosshairTime, formatChartTickMark } from './chartTime';
import type { CandleInterval } from '@/shared/contracts/types';
import type { TimezonePreference } from '@/shared/formatting/formatters';

export type ChartStyle = 'CANDLE' | 'VOLUME_CANDLE' | 'AREA';
export type ChartTimeframe = CandleInterval | '1mo' | '1y';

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

export interface TimeframeOptionItem {
  value: ChartTimeframe;
  label: string;
  badge?: string;
  title: string;
}

export interface TimeframeGroupSpec {
  id: 'minutes' | 'hours' | 'higher';
  heading: string;
  items: readonly TimeframeOptionItem[];
}

export const CHART_TIMEFRAME_OPTIONS: readonly TimeframeOptionItem[] = [
  {
    value: '1m',
    label: '1dk',
    title: '1 Dakikalık Mum (10 Saatlik Ön Yükleme · Sola Sürükle: Daha Eski Geçmiş)',
  },
  {
    value: '5m',
    label: '5dk',
    title: '5 Dakikalık Mum (~2 Günlük Ön Yükleme · Sola Sürükle: Daha Eski Geçmiş)',
  },
  {
    value: '15m',
    label: '15dk',
    title: '15 Dakikalık Mum (7.5 Günlük Ön Yükleme · Sola Sürükle: Daha Eski Geçmiş)',
  },
  {
    value: '1h',
    label: '1s',
    title: '1 Saatlik Mum (30 Günlük Ön Yükleme · Sola Sürükle: Daha Eski Geçmiş)',
  },
  {
    value: '4h',
    label: '4s',
    title: '4 Saatlik Mum (4 Aylık Ön Yükleme · Sola Sürükle: Daha Eski Geçmiş)',
  },
  {
    value: '1d',
    label: '1G',
    title: '1 Günlük Mum (2 Yıllık Ön Yükleme · Sola Sürükle: Daha Eski Geçmiş)',
  },
  {
    value: '1mo',
    label: '1A',
    title: '1 Aylık Görünüm (30 Gün Odak · ~5 Ay Ön Yükleme + Geçmişe Kaydırma)',
  },
  {
    value: '1y',
    label: '1Y',
    title: '1 Yıllık Görünüm (365 Gün Odak · ~2.7 Yıl Ön Yükleme + Sınırsız Geçmiş)',
  },
];

export const ALL_BINANCE_TIMEFRAME_GROUPS: readonly TimeframeGroupSpec[] = [
  {
    id: 'minutes',
    heading: 'Dakikalık',
    items: [
      { value: '1m', label: '1dk', badge: '1m', title: 'Binance 1 Dakikalık Mum (10 Saat Ön Yükleme)' },
      { value: '3m', label: '3dk', badge: '3m', title: 'Binance 3 Dakikalık Mum (~30 Saat Ön Yükleme)' },
      { value: '5m', label: '5dk', badge: '5m', title: 'Binance 5 Dakikalık Mum (~2 Gün Ön Yükleme)' },
      { value: '15m', label: '15dk', badge: '15m', title: 'Binance 15 Dakikalık Mum (7.5 Gün Ön Yükleme)' },
      { value: '30m', label: '30dk', badge: '30m', title: 'Binance 30 Dakikalık Mum (15 Gün Ön Yükleme)' },
    ],
  },
  {
    id: 'hours',
    heading: 'Saatlik',
    items: [
      { value: '1h', label: '1s', badge: '1h', title: 'Binance 1 Saatlik Mum (30 Gün Ön Yükleme)' },
      { value: '2h', label: '2s', badge: '2h', title: 'Binance 2 Saatlik Mum (60 Gün Ön Yükleme)' },
      { value: '4h', label: '4s', badge: '4h', title: 'Binance 4 Saatlik Mum (4 Ay Ön Yükleme)' },
      { value: '6h', label: '6s', badge: '6h', title: 'Binance 6 Saatlik Mum (6 Ay Ön Yükleme)' },
      { value: '8h', label: '8s', badge: '8h', title: 'Binance 8 Saatlik Mum (8 Ay Ön Yükleme)' },
      { value: '12h', label: '12s', badge: '12h', title: 'Binance 12 Saatlik Mum (1 Yıl Ön Yükleme)' },
    ],
  },
  {
    id: 'higher',
    heading: 'Gün / Hafta / Ay / Görünüm',
    items: [
      { value: '1d', label: '1G', badge: '1d', title: 'Binance 1 Günlük Mum (2 Yıl Ön Yükleme)' },
      { value: '3d', label: '3G', badge: '3d', title: 'Binance 3 Günlük Mum (~3.5 Yıl Ön Yükleme)' },
      { value: '1w', label: '1H', badge: '1w', title: 'Binance 1 Haftalık Mum (~5 Yıl Ön Yükleme)' },
      { value: '1M', label: '1Ay', badge: '1M', title: 'Binance 1 Aylık Mum (Tüm Geçmiş)' },
      { value: '1mo', label: '1A', badge: '4h·30G', title: '1 Aylık Geniş Görünüm (30 Gün Odak · 4s Mum)' },
      { value: '1y', label: '1Y', badge: '1d·1Y', title: '1 Yıllık Geniş Görünüm (365 Gün Odak · 1G Mum)' },
    ],
  },
];

const ALL_TIMEFRAME_META = new Map<ChartTimeframe, TimeframeOptionItem>(
  ALL_BINANCE_TIMEFRAME_GROUPS.flatMap((g) => g.items.map((item) => [item.value, item])),
);

export function getTimeframeMeta(tf: ChartTimeframe): TimeframeOptionItem {
  return (
    ALL_TIMEFRAME_META.get(tf) ?? {
      value: tf,
      label: tf,
      title: tf,
    }
  );
}

export function candleRefetchIntervalMs(tf: ChartTimeframe): number {
  return tf === '1m' || tf === '3m' ? 1_500 : 2_500;
}

interface TimeframeHistorySpec {
  interval: CandleInterval;
  intervalMs: number;
  lookbackBars: number;
  limit: number;
  alignMs: number;
  initialVisibleBars: number;
}

const TIMEFRAME_SPECS: Record<ChartTimeframe, TimeframeHistorySpec> = {
  '1m': {
    interval: '1m',
    intervalMs: 60_000,
    lookbackBars: 600,
    limit: 640,
    alignMs: 900_000,
    initialVisibleBars: 120,
  },
  '3m': {
    interval: '3m',
    intervalMs: 180_000,
    lookbackBars: 600,
    limit: 640,
    alignMs: 1_800_000,
    initialVisibleBars: 120,
  },
  '5m': {
    interval: '5m',
    intervalMs: 300_000,
    lookbackBars: 600,
    limit: 640,
    alignMs: 3_600_000,
    initialVisibleBars: 120,
  },
  '15m': {
    interval: '15m',
    intervalMs: 900_000,
    lookbackBars: 720,
    limit: 750,
    alignMs: 3_600_000,
    initialVisibleBars: 140,
  },
  '30m': {
    interval: '30m',
    intervalMs: 1_800_000,
    lookbackBars: 720,
    limit: 750,
    alignMs: 3_600_000,
    initialVisibleBars: 144,
  },
  '1h': {
    interval: '1h',
    intervalMs: 3_600_000,
    lookbackBars: 720,
    limit: 750,
    alignMs: 21_600_000,
    initialVisibleBars: 168,
  },
  '2h': {
    interval: '2h',
    intervalMs: 7_200_000,
    lookbackBars: 720,
    limit: 750,
    alignMs: 43_200_000,
    initialVisibleBars: 168,
  },
  '4h': {
    interval: '4h',
    intervalMs: 14_400_000,
    lookbackBars: 720,
    limit: 750,
    alignMs: 86_400_000,
    initialVisibleBars: 180,
  },
  '6h': {
    interval: '6h',
    intervalMs: 21_600_000,
    lookbackBars: 720,
    limit: 750,
    alignMs: 86_400_000,
    initialVisibleBars: 160,
  },
  '8h': {
    interval: '8h',
    intervalMs: 28_800_000,
    lookbackBars: 720,
    limit: 750,
    alignMs: 86_400_000,
    initialVisibleBars: 150,
  },
  '12h': {
    interval: '12h',
    intervalMs: 43_200_000,
    lookbackBars: 730,
    limit: 750,
    alignMs: 86_400_000,
    initialVisibleBars: 160,
  },
  '1d': {
    interval: '1d',
    intervalMs: 86_400_000,
    lookbackBars: 730,
    limit: 750,
    alignMs: 86_400_000,
    initialVisibleBars: 180,
  },
  '3d': {
    interval: '3d',
    intervalMs: 259_200_000,
    lookbackBars: 420,
    limit: 450,
    alignMs: 86_400_000,
    initialVisibleBars: 160,
  },
  '1w': {
    interval: '1w',
    intervalMs: 604_800_000,
    lookbackBars: 260,
    limit: 280,
    alignMs: 86_400_000,
    initialVisibleBars: 130,
  },
  '1M': {
    interval: '1M',
    intervalMs: 2_592_000_000,
    lookbackBars: 84,
    limit: 100,
    alignMs: 86_400_000,
    initialVisibleBars: 60,
  },
  '1mo': {
    interval: '4h',
    intervalMs: 14_400_000,
    lookbackBars: 900,
    limit: 930,
    alignMs: 86_400_000,
    initialVisibleBars: 180,
  },
  '1y': {
    interval: '1d',
    intervalMs: 86_400_000,
    lookbackBars: 990,
    limit: 1000,
    alignMs: 86_400_000,
    initialVisibleBars: 365,
  },
};

const VALID_TIMEFRAMES: readonly ChartTimeframe[] = [
  '1m',
  '3m',
  '5m',
  '15m',
  '30m',
  '1h',
  '2h',
  '4h',
  '6h',
  '8h',
  '12h',
  '1d',
  '3d',
  '1w',
  '1M',
  '1mo',
  '1y',
];

export function parseChartTimeframe(raw: string | null | undefined): ChartTimeframe {
  if (raw && (VALID_TIMEFRAMES as readonly string[]).includes(raw)) {
    return raw as ChartTimeframe;
  }
  return '15m';
}

export interface ResolvedCandleRequest {
  interval: CandleInterval;
  limit: number;
  startTime: number;
  initialVisibleBars: number;
  cacheTag: string;
}

export function resolveCandleRequestParams(
  timeframe: ChartTimeframe,
  _defaultLimit = 120,
  nowMs = Date.now(),
): ResolvedCandleRequest {
  const spec = TIMEFRAME_SPECS[timeframe] ?? TIMEFRAME_SPECS['15m'];
  const rawStart = nowMs - spec.lookbackBars * spec.intervalMs;
  const startTime = Math.max(1, Math.floor(rawStart / spec.alignMs) * spec.alignMs);
  return {
    interval: spec.interval,
    limit: spec.limit,
    startTime,
    initialVisibleBars: spec.initialVisibleBars,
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
    case '1mo':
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
      rightOffset: 3,
      minBarSpacing: 0.5,
      tickMarkFormatter: (time: Time, tickMarkType: TickMarkType) =>
        formatChartTickMark(time, tickMarkType, timezone),
    },
  };
}
