import { useMemo, useState } from 'react';
import { AlertTriangle, BarChart2, BarChart3, TrendingUp } from 'lucide-react';
import type { CandleSeriesResponse } from '@/shared/contracts/types';
import { toChartNumber } from '@/shared/formatting/chartNumber';
import {
  formatPrice,
  formatTimestamp,
  type TimezonePreference,
} from '@/shared/formatting/formatters';
import { Badge, Card, QualityBadge, Skeleton } from '@/shared/ui/Primitives';
import { ErrorBanner, EmptyState } from '@/shared/ui/Feedback';
import { cn } from '@/shared/ui/cn';
import { getChartStyleTitle, type ChartStyle, type ChartTimeframe } from './chartTheme';
import { InteractiveChartSurface, type FormattedChartBar } from './InteractiveChartSurface';

export { formatChartCrosshairTime, formatChartTickMark } from './chartTime';

const INTERVAL_OPTIONS: readonly { value: ChartTimeframe; label: string; title?: string }[] = [
  { value: '1m', label: '1dk' },
  { value: '5m', label: '5dk' },
  { value: '15m', label: '15dk' },
  { value: '1h', label: '1s' },
  { value: '4h', label: '4s' },
  { value: '1d', label: '1G' },
  { value: '1y', label: '1Y', title: '1 Yıllık Günlük Mum Grafiği (365 Gün)' },
];

export interface CandleChartProps {
  series: CandleSeriesResponse | null | undefined;
  interval: ChartTimeframe;
  onIntervalChange: (next: ChartTimeframe) => void;
  loading?: boolean;
  error?: unknown;
  onRetry?: () => void;
  timezone?: TimezonePreference;
  height?: number;
}

/**
 * F03.5 / F03.6:
 * - Mum grafiği yalnız gerçek sunucu mumlarına bağlanır; eksik mumlar (gap) asla sahte düz çizgiyle doldurulmaz.
 * - Grafik mum aralığı (interval) işlem vadesinden (horizonSeconds) tamamen bağımsızdır.
 */
export function CandleChart({
  series,
  interval,
  onIntervalChange,
  loading = false,
  error = null,
  onRetry,
  timezone = 'Europe/Istanbul',
  height = 340,
}: CandleChartProps) {
  const [chartStyle, setChartStyle] = useState<ChartStyle>('CANDLE');
  const [showVolume, setShowVolume] = useState<boolean>(true);
  const [hoveredTime, setHoveredTime] = useState<number | null>(null);

  const formattedBars: FormattedChartBar[] = useMemo(() => {
    if (!series?.bars) return [];
    const sorted = [...series.bars].sort(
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
  }, [series]);

  const activeBar = useMemo(() => {
    if (formattedBars.length === 0) return null;
    if (hoveredTime !== null) {
      const matched = formattedBars.find((b) => b.time === hoveredTime);
      if (matched) return matched;
    }
    return formattedBars[formattedBars.length - 1];
  }, [formattedBars, hoveredTime]);

  const latestBar = series?.bars?.[series.bars.length - 1] ?? null;
  const chartSymbol = series?.symbol || series?.instrumentId || 'BTCUSDT';

  const activeIsUp = activeBar ? activeBar.close >= activeBar.open : true;

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#e5e5e5] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          {chartStyle === 'AREA' ? (
            <TrendingUp className="h-4 w-4 text-[#16a34a]" aria-hidden="true" />
          ) : chartStyle === 'VOLUME_CANDLE' ? (
            <BarChart3 className="h-4 w-4 text-[#16a34a]" aria-hidden="true" />
          ) : (
            <BarChart2 className="h-4 w-4 text-[#16a34a]" aria-hidden="true" />
          )}
          <span className="text-xs font-semibold text-[#0a0a0a]">
            {getChartStyleTitle(chartStyle)}
            {series?.symbol ? ` · ${series.symbol}` : ''}
          </span>
          {series && series.quality !== 'FRESH' && <QualityBadge quality={series.quality} />}
          {series && series.gapCount > 0 && (
            <Badge tone="wait">
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              {series.gapCount} Mum Boşluğu (Sahte Çubuk Eklenmedi)
            </Badge>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1" role="group" aria-label="Grafik türü">
            <button
              type="button"
              onClick={() => setChartStyle('CANDLE')}
              aria-pressed={chartStyle === 'CANDLE'}
              className={cn(
                'rounded-none border px-2 py-1 font-mono text-xs transition-colors',
                chartStyle === 'CANDLE'
                  ? 'border-[#0a0a0a] bg-[#0a0a0a] font-semibold text-white'
                  : 'border-[#e5e5e5] bg-[#f5f5f5] text-[#737373] hover:border-[#0a0a0a] hover:text-[#0a0a0a]',
              )}
            >
              Mum
            </button>
            <button
              type="button"
              onClick={() => setChartStyle('VOLUME_CANDLE')}
              aria-pressed={chartStyle === 'VOLUME_CANDLE'}
              className={cn(
                'rounded-none border px-2 py-1 font-mono text-xs transition-colors',
                chartStyle === 'VOLUME_CANDLE'
                  ? 'border-[#16a34a] bg-[#16a34a] font-semibold text-white'
                  : 'border-[#e5e5e5] bg-[#f5f5f5] text-[#737373] hover:border-[#16a34a] hover:text-[#16a34a]',
              )}
            >
              Hacimli Mum
            </button>
            <button
              type="button"
              onClick={() => setChartStyle('AREA')}
              aria-pressed={chartStyle === 'AREA'}
              className={cn(
                'rounded-none border px-2 py-1 font-mono text-xs transition-colors',
                chartStyle === 'AREA'
                  ? 'border-[#0a0a0a] bg-[#0a0a0a] font-semibold text-white'
                  : 'border-[#e5e5e5] bg-[#f5f5f5] text-[#737373] hover:border-[#0a0a0a] hover:text-[#0a0a0a]',
              )}
            >
              Alan
            </button>
          </div>

          <button
            type="button"
            onClick={() => setShowVolume((v) => !v)}
            aria-pressed={showVolume}
            className={cn(
              'rounded-none border px-2 py-1 font-mono text-xs transition-colors',
              showVolume
                ? 'border-[#16a34a] bg-emerald-50 font-semibold text-[#15803d]'
                : 'border-[#e5e5e5] bg-[#f5f5f5] text-[#737373] hover:border-[#0a0a0a] hover:text-[#0a0a0a]',
            )}
          >
            Hacim
          </button>

          <span className="h-4 w-px bg-[#d4d4d4]" aria-hidden="true" />

          <div className="flex items-center gap-1" role="group" aria-label="Grafik zaman aralığı">
            {INTERVAL_OPTIONS.map((item) => (
              <button
                key={item.value}
                type="button"
                title={item.title}
                onClick={() => onIntervalChange(item.value)}
                aria-pressed={interval === item.value}
                className={cn(
                  'rounded-none border px-2 py-1 font-mono text-xs transition-colors',
                  interval === item.value
                    ? 'border-[#0a0a0a] bg-[#0a0a0a] font-semibold text-white'
                    : 'border-[#e5e5e5] bg-[#f5f5f5] text-[#737373] hover:border-[#0a0a0a] hover:text-[#0a0a0a]',
                )}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="p-3">
        {loading ? (
          <Skeleton className="w-full" />
        ) : error ? (
          <ErrorBanner error={error} title="Mum verisi yüklenemedi" onRetry={onRetry} />
        ) : !series || series.bars.length === 0 ? (
          <EmptyState
            title="Mum verisi bulunmuyor"
            description="Seçilen sözleşme ve zaman aralığı için henüz doğrulanmış OHLCV mumu mevcut değil."
          />
        ) : (
          <div className="space-y-2">
            {latestBar && activeBar && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-none border border-[#e5e5e5] bg-[#f5f5f5] px-3 py-1.5 font-mono text-[11px] text-[#0a0a0a] tabular-nums">
                <div className="flex flex-wrap items-center gap-3">
                  <span>Açılış: {formatPrice(String(activeBar.open))}</span>
                  <span className="font-semibold text-[#16a34a]">
                    Yüksek: {formatPrice(String(activeBar.high))}
                  </span>
                  <span className="text-[#dc2626]">
                    Düşük: {formatPrice(String(activeBar.low))}
                  </span>
                  <span className={cn('font-semibold', activeIsUp ? 'text-[#16a34a]' : 'text-[#dc2626]')}>
                    Kapanış: {formatPrice(String(activeBar.close))}
                  </span>
                  <span className="text-[#737373]">
                    Hacim: {formatPrice(String(activeBar.volume), 2)}
                  </span>
                </div>
                <span className="text-[10px] text-[#737373]">
                  Son Mum: {formatTimestamp(latestBar.openTime, timezone)}
                </span>
              </div>
            )}

            <InteractiveChartSurface
              symbol={chartSymbol}
              interval={interval}
              bars={formattedBars}
              chartStyle={chartStyle}
              showVolume={showVolume}
              timezone={timezone}
              height={height}
              containerTestId="candle-chart-canvas"
              onCrosshairTimeChange={setHoveredTime}
              fallbackContent={
                <div
                  data-testid="candle-chart-fallback"
                  className="rounded-none border border-[#e5e5e5] bg-[#f5f5f5] p-3 font-mono text-xs text-[#0a0a0a]"
                >
                  Toplam {series.bars.length} doğrulanmış mum yüklendi ({series.interval}).
                </div>
              }
            />
          </div>
        )}
      </div>
    </Card>
  );
}
