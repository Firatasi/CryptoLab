import type { IChartApi, ISeriesApi, Logical, SeriesType, Time } from 'lightweight-charts';

export type DrawingToolId =
  | 'SELECT'
  | 'TREND_LINE'
  | 'RAY'
  | 'EXTENDED_LINE'
  | 'ARROW_LINE'
  | 'HORIZONTAL_LINE'
  | 'HORIZONTAL_RAY'
  | 'VERTICAL_LINE'
  | 'PARALLEL_CHANNEL'
  | 'FIB_RETRACEMENT'
  | 'FIB_EXTENSION'
  | 'RECTANGLE'
  | 'ELLIPSE'
  | 'POLYLINE'
  | 'BRUSH'
  | 'LONG_POSITION'
  | 'SHORT_POSITION'
  | 'PRICE_RANGE'
  | 'TEXT';

export type ActiveDrawingTool = Exclude<DrawingToolId, 'SELECT'>;

export type LineDashStyle = 'SOLID' | 'DASHED' | 'DOTTED';

export interface ChartPoint {
  time: number;
  price: number;
}

export interface ScreenPoint {
  x: number;
  y: number;
}

export interface DrawingStyle {
  color: string;
  lineWidth: number;
  lineStyle: LineDashStyle;
  fillOpacity: number;
}

export interface ChartDrawing {
  id: string;
  tool: ActiveDrawingTool;
  points: ChartPoint[];
  style: DrawingStyle;
  text?: string;
  locked?: boolean;
  createdAt: number;
}

export interface OhlcBarCoord {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface FibLevel {
  ratio: number;
  price: number;
  color: string;
}

export const DRAWING_COLORS = [
  '#2563eb',
  '#16a34a',
  '#dc2626',
  '#d97706',
  '#7c3aed',
  '#0f172a',
] as const;

export function generateRandomDrawingColor(excludeHex?: string): string {
  const excluded = (excludeHex ?? '').toLowerCase();
  for (let attempt = 0; attempt < 8; attempt++) {
    const h = Math.floor(Math.random() * 360);
    const s = 68 + Math.floor(Math.random() * 24);
    const l = 46 + Math.floor(Math.random() * 14);
    const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
    const channel = (n: number) => {
      const k = (n + h / 30) % 12;
      const val = l / 100 - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
      return Math.round(255 * val)
        .toString(16)
        .padStart(2, '0');
    };
    const hex = `#${channel(0)}${channel(8)}${channel(4)}`;
    if (hex.toLowerCase() !== excluded) {
      return hex;
    }
  }
  return '#0ea5e9';
}

export const DEFAULT_DRAWING_STYLE: DrawingStyle = {
  color: '#2563eb',
  lineWidth: 1.75,
  lineStyle: 'SOLID',
  fillOpacity: 0.14,
};

export const FIB_RETRACEMENT_LEVELS: readonly { ratio: number; color: string }[] = [
  { ratio: 0, color: '#64748b' },
  { ratio: 0.236, color: '#ef4444' },
  { ratio: 0.382, color: '#f59e0b' },
  { ratio: 0.5, color: '#10b981' },
  { ratio: 0.618, color: '#059669' },
  { ratio: 0.786, color: '#3b82f6' },
  { ratio: 1, color: '#64748b' },
  { ratio: 1.618, color: '#8b5cf6' },
];

export const FIB_EXTENSION_LEVELS: readonly { ratio: number; color: string }[] = [
  { ratio: 0, color: '#64748b' },
  { ratio: 0.382, color: '#f59e0b' },
  { ratio: 0.618, color: '#059669' },
  { ratio: 1, color: '#2563eb' },
  { ratio: 1.272, color: '#7c3aed' },
  { ratio: 1.618, color: '#dc2626' },
  { ratio: 2.618, color: '#be185d' },
];

export type ToolCategory = 'CURSOR' | 'LINES' | 'FIB' | 'SHAPES' | 'TRADING' | 'TEXT';

export interface DrawingToolMeta {
  id: DrawingToolId;
  category: ToolCategory;
  label: string;
  shortHint: string;
  requiredPoints: number;
  shortcut?: string;
}

export const DRAWING_TOOL_METAS: readonly DrawingToolMeta[] = [
  { id: 'SELECT', category: 'CURSOR', label: 'İmleç / Seç', shortHint: 'Grafiği kaydır veya çizimleri seçip düzenle', requiredPoints: 0, shortcut: 'Esc' },
  { id: 'TREND_LINE', category: 'LINES', label: 'Trend Çizgisi', shortHint: 'İki nokta arası trend çizgisi', requiredPoints: 2, shortcut: 'Alt+T' },
  { id: 'RAY', category: 'LINES', label: 'Işın (Ray)', shortHint: 'Başlangıçtan sağa sonsuz uzanan ışın', requiredPoints: 2 },
  { id: 'EXTENDED_LINE', category: 'LINES', label: 'Uzatılmış Çizgi', shortHint: 'İki yöne sonsuz uzanan çizgi', requiredPoints: 2 },
  { id: 'ARROW_LINE', category: 'LINES', label: 'Ok Çizgisi', shortHint: 'Yönlü trend oku', requiredPoints: 2 },
  { id: 'HORIZONTAL_LINE', category: 'LINES', label: 'Yatay Çizgi', shortHint: 'Tüm grafikte yatay destek/direnç', requiredPoints: 1, shortcut: 'Alt+H' },
  { id: 'HORIZONTAL_RAY', category: 'LINES', label: 'Yatay Işın', shortHint: 'Seçilen mumdan sağa yatay ışın', requiredPoints: 1 },
  { id: 'VERTICAL_LINE', category: 'LINES', label: 'Dikey Çizgi', shortHint: 'Zaman ekseni dikey işareti', requiredPoints: 1, shortcut: 'Alt+V' },
  { id: 'PARALLEL_CHANNEL', category: 'LINES', label: 'Paralel Kanal', shortHint: '3 noktalı trend kanalı (taban + genişlik)', requiredPoints: 3 },
  { id: 'FIB_RETRACEMENT', category: 'FIB', label: 'Fibonacci Düzeltmesi', shortHint: '2 nokta arası 0 – 1.618 Fib seviyeleri', requiredPoints: 2, shortcut: 'Alt+F' },
  { id: 'FIB_EXTENSION', category: 'FIB', label: 'Trend Bazlı Fib Uzantısı', shortHint: '3 noktalı (A-B-C) Fib projeksiyonu', requiredPoints: 3 },
  { id: 'RECTANGLE', category: 'SHAPES', label: 'Dikdörtgen / Bölge', shortHint: 'Arz-talep veya Order Block kutusu', requiredPoints: 2 },
  { id: 'ELLIPSE', category: 'SHAPES', label: 'Daire / Elips', shortHint: 'Önemli bölge vurgulama elipsi', requiredPoints: 2 },
  { id: 'POLYLINE', category: 'SHAPES', label: 'Çoklu Dalga (Yol)', shortHint: 'Çok noktalı Elliott/ZigZag yolu (Çift tıkla bitir)', requiredPoints: 99 },
  { id: 'BRUSH', category: 'SHAPES', label: 'Serbest Fırça', shortHint: 'Sürükleyerek serbest el çizimi', requiredPoints: 2 },
  { id: 'LONG_POSITION', category: 'TRADING', label: 'Alış Pozisyonu (Long R:R)', shortHint: 'Tıkla: Giriş + Yeşil Hedef + Kırmızı Stop', requiredPoints: 1 },
  { id: 'SHORT_POSITION', category: 'TRADING', label: 'Satış Pozisyonu (Short R:R)', shortHint: 'Tıkla: Giriş + Kırmızı Stop + Yeşil Hedef', requiredPoints: 1 },
  { id: 'PRICE_RANGE', category: 'TRADING', label: 'Fiyat & Tarih Ölçer', shortHint: 'İki nokta arası ΔUSDT, % değişim ve bar sayısı', requiredPoints: 2 },
  { id: 'TEXT', category: 'TEXT', label: 'Metin Notu', shortHint: 'Grafik üzerine serbest not etiketi ekle', requiredPoints: 1 },
];

export function getToolMeta(id: DrawingToolId): DrawingToolMeta {
  return DRAWING_TOOL_METAS.find((m) => m.id === id) ?? DRAWING_TOOL_METAS[0];
}

export function computeFibRetracementLevels(p1: ChartPoint, p2: ChartPoint): FibLevel[] {
  const diff = p1.price - p2.price;
  return FIB_RETRACEMENT_LEVELS.map((lvl) => ({
    ratio: lvl.ratio,
    price: p2.price + diff * lvl.ratio,
    color: lvl.color,
  }));
}

export function computeFibExtensionLevels(p1: ChartPoint, p2: ChartPoint, p3: ChartPoint): FibLevel[] {
  const impulse = p2.price - p1.price;
  return FIB_EXTENSION_LEVELS.map((lvl) => ({
    ratio: lvl.ratio,
    price: p3.price + impulse * lvl.ratio,
    color: lvl.color,
  }));
}

export function computePositionRiskMetrics(
  tool: 'LONG_POSITION' | 'SHORT_POSITION',
  entry: ChartPoint,
  target: ChartPoint,
  stop: ChartPoint,
): {
  isLong: boolean;
  entryPrice: number;
  targetPrice: number;
  stopPrice: number;
  rewardAbs: number;
  riskAbs: number;
  rewardPct: number;
  riskPct: number;
  rrRatio: number | null;
} {
  const isLong = tool === 'LONG_POSITION';
  const entryPrice = entry.price;
  const targetPrice = target.price;
  const stopPrice = stop.price;
  const rewardAbs = isLong ? targetPrice - entryPrice : entryPrice - targetPrice;
  const riskAbs = isLong ? entryPrice - stopPrice : stopPrice - entryPrice;
  const rewardPct = entryPrice > 0 ? (rewardAbs / entryPrice) * 100 : 0;
  const riskPct = entryPrice > 0 ? (riskAbs / entryPrice) * 100 : 0;
  const rrRatio = riskAbs > 0 ? Math.max(0, rewardAbs) / riskAbs : null;
  return {
    isLong,
    entryPrice,
    targetPrice,
    stopPrice,
    rewardAbs,
    riskAbs,
    rewardPct,
    riskPct,
    rrRatio,
  };
}

export function formatDurationShort(deltaSeconds: number): string {
  const abs = Math.max(0, Math.round(Math.abs(deltaSeconds)));
  const days = Math.floor(abs / 86400);
  const hours = Math.floor((abs % 86400) / 3600);
  const mins = Math.floor((abs % 3600) / 60);
  if (days > 0) return `${days}g ${hours}s`;
  if (hours > 0) return `${hours}s ${mins}dk`;
  if (mins > 0) return `${mins}dk`;
  return `${abs}sn`;
}

export function dashArrayForStyle(style: LineDashStyle, lineWidth: number): string | undefined {
  if (style === 'DASHED') {
    const d = Math.max(5, Math.round(lineWidth * 3));
    return `${d},${Math.max(4, Math.round(d * 0.65))}`;
  }
  if (style === 'DOTTED') {
    const dot = Math.max(2, Math.round(lineWidth));
    return `${dot},${Math.max(3, dot * 2)}`;
  }
  return undefined;
}

export function projectTimeToX(
  targetTime: number,
  bars: readonly OhlcBarCoord[],
  chart: IChartApi,
  intervalSeconds: number,
): number | null {
  const ts = chart.timeScale();
  const direct = ts.timeToCoordinate(targetTime as Time);
  if (direct !== null && Number.isFinite(direct)) {
    return direct;
  }
  if (bars.length === 0) return null;

  const first = bars[0];
  const last = bars[bars.length - 1];
  const safeInterval = Math.max(1, intervalSeconds);

  if (targetTime <= first.time) {
    const logicalOffset = (targetTime - first.time) / safeInterval;
    const coord = ts.logicalToCoordinate(logicalOffset as Logical);
    if (coord !== null && Number.isFinite(coord)) return coord;
    if (bars.length >= 2) {
      const x0 = ts.logicalToCoordinate(0 as Logical);
      const x1 = ts.logicalToCoordinate(1 as Logical);
      if (x0 !== null && x1 !== null) {
        return x0 + logicalOffset * (x1 - x0);
      }
    }
    return null;
  }

  if (targetTime >= last.time) {
    const lastIdx = bars.length - 1;
    const logicalOffset = lastIdx + (targetTime - last.time) / safeInterval;
    const coord = ts.logicalToCoordinate(logicalOffset as Logical);
    if (coord !== null && Number.isFinite(coord)) return coord;
    if (bars.length >= 2) {
      const xPrev = ts.logicalToCoordinate((lastIdx - 1) as Logical);
      const xLast = ts.logicalToCoordinate(lastIdx as Logical);
      if (xPrev !== null && xLast !== null) {
        return xLast + ((targetTime - last.time) / safeInterval) * (xLast - xPrev);
      }
    }
    return null;
  }

  // Aradaki mumlar (ör. periyot değişikliğinde bar hizası dışındaysa) için ikili arama ile enterpolasyon
  let lo = 0;
  let hi = bars.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].time <= targetTime) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const bLo = bars[lo];
  const bHi = bars[hi];
  const xLo = ts.logicalToCoordinate(lo as Logical);
  const xHi = ts.logicalToCoordinate(hi as Logical);
  if (xLo === null || xHi === null) return xLo ?? xHi;
  const span = bHi.time - bLo.time;
  if (span <= 0) return xLo;
  return xLo + ((targetTime - bLo.time) / span) * (xHi - xLo);
}

export function projectPointToScreen(
  pt: ChartPoint,
  bars: readonly OhlcBarCoord[],
  chart: IChartApi,
  priceSeries: ISeriesApi<SeriesType>,
  intervalSeconds: number,
): ScreenPoint | null {
  const x = projectTimeToX(pt.time, bars, chart, intervalSeconds);
  const y = priceSeries.priceToCoordinate(pt.price);
  if (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y)) {
    return null;
  }
  return { x, y };
}

export function screenToChartPoint(
  x: number,
  y: number,
  bars: readonly OhlcBarCoord[],
  chart: IChartApi,
  priceSeries: ISeriesApi<SeriesType>,
  intervalSeconds: number,
  magnetEnabled = false,
): { point: ChartPoint; snappedScreen: ScreenPoint | null } | null {
  const rawPrice = priceSeries.coordinateToPrice(y);
  if (rawPrice === null || !Number.isFinite(rawPrice)) {
    return null;
  }
  const ts = chart.timeScale();
  const safeInterval = Math.max(1, intervalSeconds);

  let resolvedTime: number | null = null;
  const directTime = ts.coordinateToTime(x);
  if (directTime !== null) {
    resolvedTime = Number(directTime);
  } else if (bars.length > 0) {
    const logical = ts.coordinateToLogical(x);
    if (logical !== null && Number.isFinite(logical)) {
      const idx = Math.round(logical);
      if (idx >= 0 && idx < bars.length) {
        resolvedTime = bars[idx].time;
      } else if (idx < 0) {
        resolvedTime = bars[0].time + idx * safeInterval;
      } else {
        const lastIdx = bars.length - 1;
        resolvedTime = bars[lastIdx].time + (idx - lastIdx) * safeInterval;
      }
    }
  }

  if (resolvedTime === null || !Number.isFinite(resolvedTime)) {
    return null;
  }

  let finalPrice = Number(rawPrice);
  let snappedScreen: ScreenPoint | null = null;

  if (magnetEnabled && bars.length > 0) {
    let closestBar: OhlcBarCoord | null = null;
    let bestTimeDiff = Number.POSITIVE_INFINITY;
    for (const b of bars) {
      const diff = Math.abs(b.time - resolvedTime);
      if (diff < bestTimeDiff) {
        bestTimeDiff = diff;
        closestBar = b;
      }
    }
    if (closestBar && bestTimeDiff <= safeInterval * 1.5) {
      const candidates = [closestBar.open, closestBar.high, closestBar.low, closestBar.close];
      let bestPrice = finalPrice;
      let bestDistPx = 28;
      let bestSnapY: number | null = null;
      for (const p of candidates) {
        const py = priceSeries.priceToCoordinate(p);
        if (py !== null && Number.isFinite(py)) {
          const dist = Math.abs(py - y);
          if (dist <= bestDistPx) {
            bestDistPx = dist;
            bestPrice = p;
            bestSnapY = py;
          }
        }
      }
      if (bestSnapY !== null) {
        finalPrice = bestPrice;
        resolvedTime = closestBar.time;
        const sx = projectTimeToX(closestBar.time, bars, chart, intervalSeconds);
        if (sx !== null) {
          snappedScreen = { x: sx, y: bestSnapY };
        }
      }
    }
  }

  return {
    point: { time: resolvedTime, price: finalPrice },
    snappedScreen,
  };
}

/**
 * Ray / Extended Line çizgilerini görünür alan sınırlarına kırpar.
 */
export function clipInfiniteLine(
  p1: ScreenPoint,
  p2: ScreenPoint,
  width: number,
  height: number,
  mode: 'SEGMENT' | 'RAY' | 'EXTENDED',
): { a: ScreenPoint; b: ScreenPoint } | null {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  if (Math.hypot(dx, dy) < 0.5) return null;
  if (mode === 'SEGMENT') return { a: p1, b: p2 };

  const diag = Math.hypot(width, height) + 40;
  const ux = dx / Math.hypot(dx, dy);
  const uy = dy / Math.hypot(dx, dy);

  if (mode === 'RAY') {
    return {
      a: p1,
      b: { x: p1.x + ux * diag, y: p1.y + uy * diag },
    };
  }
  return {
    a: { x: p1.x - ux * diag, y: p1.y - uy * diag },
    b: { x: p1.x + ux * diag, y: p1.y + uy * diag },
  };
}

const DRAWINGS_STORAGE_PREFIX = 'cryptolab.chart.drawings.v1.';
const DRAWINGS_EVENT = 'cryptolab:chart-drawings-changed';

function normalizeSymbolKey(symbol: string | null | undefined): string {
  return (symbol ?? 'BTCUSDT').trim().toUpperCase() || 'BTCUSDT';
}

export function loadDrawingsForSymbol(symbol: string | null | undefined): ChartDrawing[] {
  if (typeof window === 'undefined') return [];
  const sym = normalizeSymbolKey(symbol);
  try {
    const raw = window.localStorage.getItem(`${DRAWINGS_STORAGE_PREFIX}${sym}`);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ChartDrawing =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as ChartDrawing).id === 'string' &&
        typeof (item as ChartDrawing).tool === 'string' &&
        Array.isArray((item as ChartDrawing).points),
    );
  } catch {
    return [];
  }
}

export function saveDrawingsForSymbol(symbol: string | null | undefined, drawings: ChartDrawing[]): void {
  if (typeof window === 'undefined') return;
  const sym = normalizeSymbolKey(symbol);
  try {
    window.localStorage.setItem(`${DRAWINGS_STORAGE_PREFIX}${sym}`, JSON.stringify(drawings));
    window.dispatchEvent(
      new CustomEvent(DRAWINGS_EVENT, {
        detail: { symbol: sym, drawings },
      }),
    );
  } catch {
    // Storage devre dışıysa çalışma belleğinde kalır
  }
}

export function subscribeDrawingsSync(
  symbol: string | null | undefined,
  onSync: (next: ChartDrawing[]) => void,
): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const sym = normalizeSymbolKey(symbol);
  const handleCustom = (evt: Event) => {
    const detail = (evt as CustomEvent<{ symbol?: string; drawings?: ChartDrawing[] }>).detail;
    if (detail?.symbol === sym && Array.isArray(detail.drawings)) {
      onSync(detail.drawings);
    }
  };
  const handleStorage = (evt: StorageEvent) => {
    if (evt.key === `${DRAWINGS_STORAGE_PREFIX}${sym}`) {
      onSync(loadDrawingsForSymbol(sym));
    }
  };
  window.addEventListener(DRAWINGS_EVENT, handleCustom);
  window.addEventListener('storage', handleStorage);
  return () => {
    window.removeEventListener(DRAWINGS_EVENT, handleCustom);
    window.removeEventListener('storage', handleStorage);
  };
}

export function createDrawingId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `drw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
