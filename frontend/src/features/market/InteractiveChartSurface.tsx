import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { IChartApi, ISeriesApi, SeriesType, Time } from 'lightweight-charts';
import { createChart } from 'lightweight-charts';
import { cn } from '@/shared/ui/cn';
import type { TimezonePreference } from '@/shared/formatting/formatters';
import { useTheme } from '@/features/theme/ThemeContext';
import { classifyChartSeriesUpdate, type ChartRenderMeta } from './liveMarketStream';
import {
  CHART_COLORS,
  computeAverageVolume,
  createCryptoLabChartOptions,
  intervalToSeconds,
  volumeBarColor,
  type ChartStyle,
  type ChartTimeframe,
} from './chartTheme';
import { VolumeCandlesPaneView, type VolumeCandleData } from './volumeCandlesSeries';
import type { OhlcBarCoord } from './chartDrawings';
import { useChartDrawingsController } from './useChartDrawingsController';
import { ChartDrawingToolbar, ChartQuickStyleBar } from './ChartDrawingToolbar';
import { ChartDrawingOverlay } from './ChartDrawingOverlay';

export interface FormattedChartBar extends OhlcBarCoord {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  openTimeIso?: string;
}

export interface InteractiveChartSurfaceProps {
  symbol: string;
  interval: ChartTimeframe;
  bars: readonly FormattedChartBar[];
  chartStyle: ChartStyle;
  showVolume: boolean;
  showMa7?: boolean;
  showMa25?: boolean;
  ma7Data?: readonly { time: Time; value: number }[];
  ma25Data?: readonly { time: Time; value: number }[];
  timezone: TimezonePreference;
  height: number;
  initialVisibleBars?: number;
  hasMoreHistory?: boolean;
  loadingHistory?: boolean;
  onLoadMoreHistory?: () => void;
  containerTestId?: string;
  fallbackContent?: ReactNode;
  onCrosshairTimeChange?: (unixSeconds: number | null) => void;
  className?: string;
}

export function InteractiveChartSurface({
  symbol,
  interval,
  bars,
  chartStyle,
  showVolume,
  showMa7 = false,
  showMa25 = false,
  ma7Data = [],
  ma25Data = [],
  timezone,
  height,
  initialVisibleBars,
  hasMoreHistory = false,
  loadingHistory = false,
  onLoadMoreHistory,
  containerTestId,
  fallbackContent,
  onCrosshairTimeChange,
  className,
}: InteractiveChartSurfaceProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const volumeCandleSeriesRef = useRef<ISeriesApi<'Custom', Time, VolumeCandleData<Time>> | null>(
    null,
  );
  const areaSeriesRef = useRef<ISeriesApi<'Area'> | null>(null);
  const ma7SeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const ma25SeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);

  const lastFitKeyRef = useRef<string | null>(null);
  const lastRenderedMetaRef = useRef<ChartRenderMeta | null>(null);
  const ma7ByTimeRef = useRef<Map<number, number>>(new Map());
  const ma25ByTimeRef = useRef<Map<number, number>>(new Map());
  const crosshairCbRef = useRef(onCrosshairTimeChange);
  crosshairCbRef.current = onCrosshairTimeChange;

  const [canvasSupported, setCanvasSupported] = useState(true);
  const [chartState, setChartState] = useState<IChartApi | null>(null);
  const [priceSeriesState, setPriceSeriesState] = useState<ISeriesApi<SeriesType> | null>(null);
  const [draftPointCount, setDraftPointCount] = useState(0);
  const [finishPolylineSignal, setFinishPolylineSignal] = useState(0);
  const [cancelDraftSignal, setCancelDraftSignal] = useState(0);

  const { isDark } = useTheme();
  const isDarkRef = useRef(isDark);
  isDarkRef.current = isDark;
  const initialVisibleBarsRef = useRef(initialVisibleBars);
  initialVisibleBarsRef.current = initialVisibleBars;
  const hasMoreHistoryRef = useRef(hasMoreHistory);
  hasMoreHistoryRef.current = hasMoreHistory;
  const loadingHistoryRef = useRef(loadingHistory);
  loadingHistoryRef.current = loadingHistory;
  const onLoadMoreHistoryRef = useRef(onLoadMoreHistory);
  onLoadMoreHistoryRef.current = onLoadMoreHistory;
  const drawingCtrl = useChartDrawingsController(symbol);
  const intervalSeconds = useMemo(() => intervalToSeconds(interval), [interval]);
  const hasBars = bars.length > 0;

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !hasBars) return;

    let has2dCanvas = false;
    try {
      const probe = document.createElement('canvas');
      has2dCanvas = Boolean(probe.getContext && probe.getContext('2d'));
    } catch {
      has2dCanvas = false;
    }
    if (!has2dCanvas) {
      setCanvasSupported(false);
      return;
    }

    let chart: IChartApi | null = null;
    try {
      chart = createChart(
        el,
        createCryptoLabChartOptions({
          width: el.clientWidth || 640,
          height,
          timezone,
          showVolume,
          isDark: isDarkRef.current,
        }),
      );

      chartRef.current = chart;
      candleSeriesRef.current = null;
      volumeCandleSeriesRef.current = null;
      areaSeriesRef.current = null;
      ma7SeriesRef.current = null;
      ma25SeriesRef.current = null;
      volumeSeriesRef.current = null;
      lastRenderedMetaRef.current = null;

      let primarySeries: ISeriesApi<SeriesType> | null = null;

      if (chartStyle === 'CANDLE') {
        const s = chart.addCandlestickSeries({
          upColor: CHART_COLORS.up,
          downColor: CHART_COLORS.down,
          borderUpColor: CHART_COLORS.upBorder,
          borderDownColor: CHART_COLORS.downBorder,
          borderVisible: true,
          wickUpColor: CHART_COLORS.up,
          wickDownColor: CHART_COLORS.down,
        });
        candleSeriesRef.current = s;
        primarySeries = s;
      } else if (chartStyle === 'VOLUME_CANDLE') {
        const s = chart.addCustomSeries(new VolumeCandlesPaneView(), {
          color: CHART_COLORS.up,
        });
        volumeCandleSeriesRef.current = s as ISeriesApi<'Custom', Time, VolumeCandleData<Time>>;
        primarySeries = s;
      } else {
        const s = chart.addAreaSeries({
          lineColor: CHART_COLORS.areaLine,
          topColor: CHART_COLORS.areaTop,
          bottomColor: CHART_COLORS.areaBottom,
          lineWidth: 2,
        });
        areaSeriesRef.current = s;
        primarySeries = s;
      }

      if (showMa7) {
        ma7SeriesRef.current = chart.addLineSeries({
          color: CHART_COLORS.ma7,
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: false,
        });
      }

      if (showMa25) {
        ma25SeriesRef.current = chart.addLineSeries({
          color: CHART_COLORS.ma25,
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: false,
        });
      }

      if (showVolume) {
        const volumeSeries = chart.addHistogramSeries({
          priceFormat: { type: 'volume' },
          priceScaleId: '',
        });
        volumeSeries.priceScale().applyOptions({
          scaleMargins: {
            top: 0.8,
            bottom: 0,
          },
        });
        volumeSeriesRef.current = volumeSeries;
      }

      chart.subscribeCrosshairMove((param) => {
        crosshairCbRef.current?.(param.time ? Number(param.time) : null);
      });

      let backfillTimer: ReturnType<typeof setTimeout> | null = null;
      chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
        if (
          !range ||
          range.from > 25 ||
          !lastFitKeyRef.current ||
          !hasMoreHistoryRef.current ||
          loadingHistoryRef.current ||
          (lastRenderedMetaRef.current?.length ?? 0) < 60
        ) {
          return;
        }
        if (backfillTimer) {
          clearTimeout(backfillTimer);
        }
        backfillTimer = setTimeout(() => {
          if (hasMoreHistoryRef.current && !loadingHistoryRef.current) {
            onLoadMoreHistoryRef.current?.();
          }
        }, 160);
      });

      lastFitKeyRef.current = null;
      setChartState(chart);
      setPriceSeriesState(primarySeries);
      setCanvasSupported(true);

      const resizeObserver =
        typeof ResizeObserver !== 'undefined'
          ? new ResizeObserver((entries) => {
              const entry = entries[0];
              if (entry && chart) {
                chart.applyOptions({
                  width: Math.max(220, Math.floor(entry.contentRect.width)),
                });
              }
            })
          : null;

      if (resizeObserver && chart) {
        resizeObserver.observe(el);
      }

      return () => {
        if (backfillTimer) {
          clearTimeout(backfillTimer);
        }
        resizeObserver?.disconnect();
        setChartState(null);
        setPriceSeriesState(null);
        candleSeriesRef.current = null;
        volumeCandleSeriesRef.current = null;
        areaSeriesRef.current = null;
        ma7SeriesRef.current = null;
        ma25SeriesRef.current = null;
        volumeSeriesRef.current = null;
        chartRef.current = null;
        lastRenderedMetaRef.current = null;
        chart?.remove();
      };
    } catch {
      setCanvasSupported(false);
    }

    return () => {
      setChartState(null);
      setPriceSeriesState(null);
    };
  }, [hasBars, height, chartStyle, showMa7, showMa25, showVolume, timezone]);

  useEffect(() => {
    if (!chartRef.current || !containerRef.current) return;
    try {
      chartRef.current.applyOptions(
        createCryptoLabChartOptions({
          width: containerRef.current.clientWidth || 640,
          height,
          timezone,
          showVolume,
          isDark,
        }),
      );
    } catch {
      // Yoksay
    }
  }, [isDark, height, timezone, showVolume]);

  useEffect(() => {
    ma7ByTimeRef.current = new Map(ma7Data.map((m) => [Number(m.time), m.value]));
    ma25ByTimeRef.current = new Map(ma25Data.map((m) => [Number(m.time), m.value]));

    if (bars.length === 0) {
      lastRenderedMetaRef.current = null;
      return;
    }

    const activeSeries =
      chartStyle === 'CANDLE'
        ? candleSeriesRef.current
        : chartStyle === 'VOLUME_CANDLE'
          ? volumeCandleSeriesRef.current
          : areaSeriesRef.current;

    if (!activeSeries) {
      return;
    }

    const fitKey = `${symbol}:${interval}:${chartStyle}:${showMa7}:${showMa25}:${showVolume}:${timezone}`;
    const firstTime = bars[0].time;
    const lastBar = bars[bars.length - 1];
    const lastTime = lastBar.time;
    const prevLastTime = bars.length >= 2 ? bars[bars.length - 2].time : null;
    const avgVolume = computeAverageVolume(bars);
    const prevMeta = lastRenderedMetaRef.current;
    const isPrependLeft =
      prevMeta !== null &&
      prevMeta.seriesKey === fitKey &&
      prevMeta.seriesInstance === activeSeries &&
      firstTime < prevMeta.firstTime;
    const prevRange = isPrependLeft
      ? chartRef.current?.timeScale().getVisibleLogicalRange() ?? null
      : null;
    const addedLeftCount = isPrependLeft
      ? bars.filter((b) => b.time < prevMeta.firstTime).length
      : 0;

    const { mode, nextMeta } = classifyChartSeriesUpdate(
      prevMeta,
      fitKey,
      activeSeries,
      firstTime,
      prevLastTime,
      lastTime,
      bars.length,
    );

    const pushBarUpdate = (bar: FormattedChartBar) => {
      const t = bar.time as Time;
      if (chartStyle === 'CANDLE' && candleSeriesRef.current) {
        candleSeriesRef.current.update({
          time: t,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
        });
      } else if (chartStyle === 'VOLUME_CANDLE' && volumeCandleSeriesRef.current) {
        volumeCandleSeriesRef.current.update({
          time: t,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
        });
      } else if (chartStyle === 'AREA' && areaSeriesRef.current) {
        areaSeriesRef.current.update({
          time: t,
          value: bar.close,
        });
      }

      if (showVolume && volumeSeriesRef.current) {
        volumeSeriesRef.current.update({
          time: t,
          value: bar.volume,
          color: volumeBarColor(bar, avgVolume),
        });
      }

      const ma7Val = ma7ByTimeRef.current.get(bar.time);
      if (showMa7 && ma7SeriesRef.current && ma7Val !== undefined) {
        ma7SeriesRef.current.update({ time: t, value: ma7Val });
      }
      const ma25Val = ma25ByTimeRef.current.get(bar.time);
      if (showMa25 && ma25SeriesRef.current && ma25Val !== undefined) {
        ma25SeriesRef.current.update({ time: t, value: ma25Val });
      }
    };

    if (mode === 'update-last') {
      pushBarUpdate(lastBar);
      return;
    }

    if (mode === 'append-one') {
      pushBarUpdate(bars[bars.length - 2]);
      pushBarUpdate(lastBar);
      lastRenderedMetaRef.current = nextMeta;
      return;
    }

    if (chartStyle === 'CANDLE' && candleSeriesRef.current) {
      candleSeriesRef.current.setData(
        bars.map(({ time, open, high, low, close }) => ({
          time: time as Time,
          open,
          high,
          low,
          close,
        })),
      );
    } else if (chartStyle === 'VOLUME_CANDLE' && volumeCandleSeriesRef.current) {
      volumeCandleSeriesRef.current.setData(
        bars.map(({ time, open, high, low, close, volume }) => ({
          time: time as Time,
          open,
          high,
          low,
          close,
          volume,
        })),
      );
    } else if (chartStyle === 'AREA' && areaSeriesRef.current) {
      areaSeriesRef.current.setData(
        bars.map(({ time, close }) => ({
          time: time as Time,
          value: close,
        })),
      );
    }

    if (showMa7 && ma7SeriesRef.current) {
      ma7SeriesRef.current.setData([...ma7Data]);
    }
    if (showMa25 && ma25SeriesRef.current) {
      ma25SeriesRef.current.setData([...ma25Data]);
    }
    if (showVolume && volumeSeriesRef.current) {
      volumeSeriesRef.current.setData(
        bars.map((b) => ({
          time: b.time as Time,
          value: b.volume,
          color: volumeBarColor(b, avgVolume),
        })),
      );
    }

    lastRenderedMetaRef.current = nextMeta;

    if (isPrependLeft && prevRange && addedLeftCount > 0) {
      chartRef.current?.timeScale().setVisibleLogicalRange({
        from: prevRange.from + addedLeftCount,
        to: prevRange.to + addedLeftCount,
      });
    } else if (lastFitKeyRef.current !== fitKey) {
      lastFitKeyRef.current = fitKey;
      const targetVisible = initialVisibleBarsRef.current;
      if (targetVisible && targetVisible > 0 && bars.length > targetVisible) {
        chartRef.current?.timeScale().setVisibleLogicalRange({
          from: bars.length - targetVisible,
          to: bars.length + 1,
        });
      } else {
        chartRef.current?.timeScale().fitContent();
      }
    }
  }, [bars, chartStyle, interval, ma7Data, ma25Data, showMa7, showMa25, showVolume, symbol, timezone]);

  const handleFinishPolyline = useCallback(() => {
    setFinishPolylineSignal((c) => c + 1);
  }, []);

  const handleCancelDraft = useCallback(() => {
    setCancelDraftSignal((c) => c + 1);
    drawingCtrl.setActiveTool('SELECT');
  }, [drawingCtrl]);

  if (!canvasSupported) {
    return (
      <div className={className}>
        {fallbackContent ?? (
          <div className="rounded-none border border-[#e5e5e5] bg-[#f5f5f5] p-3 font-mono text-xs text-[#0a0a0a]">
            Toplam {bars.length} doğrulanmış mum yüklendi ({interval}).
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className={cn(
        'flex flex-col overflow-hidden rounded-none border border-[#e5e5e5] bg-white',
        className,
      )}
    >
      <ChartQuickStyleBar
        activeTool={drawingCtrl.activeTool}
        selectedDrawing={drawingCtrl.selectedDrawing}
        style={drawingCtrl.defaultStyle}
        onChangeStyle={drawingCtrl.updateStyle}
        onToggleSelectLock={drawingCtrl.toggleSelectedLock}
        onDeleteSelected={drawingCtrl.deleteSelected}
        draftPointCount={draftPointCount}
        onFinishPolyline={handleFinishPolyline}
        onCancelDraft={handleCancelDraft}
      />

      <div className="flex min-w-0">
        <ChartDrawingToolbar
          activeTool={drawingCtrl.activeTool}
          onSelectTool={drawingCtrl.setActiveTool}
          magnetEnabled={drawingCtrl.magnetEnabled}
          onToggleMagnet={drawingCtrl.toggleMagnet}
          keepTool={drawingCtrl.keepTool}
          onToggleKeepTool={drawingCtrl.toggleKeepTool}
          drawingsHidden={drawingCtrl.drawingsHidden}
          onToggleHidden={drawingCtrl.toggleHidden}
          drawingsLocked={drawingCtrl.drawingsLocked}
          onToggleLocked={drawingCtrl.toggleLocked}
          canUndo={drawingCtrl.canUndo}
          onUndo={drawingCtrl.undo}
          drawingsCount={drawingCtrl.drawings.length}
          onClearAll={drawingCtrl.clearAll}
        />

        <div className="relative min-w-0 flex-1 bg-white">
          <div
            ref={containerRef}
            data-testid={containerTestId}
            style={{ height: `${height}px` }}
            className="w-full overflow-hidden bg-white"
          />

          {loadingHistory && (
            <div
              aria-live="polite"
              className="pointer-events-none absolute left-2 top-2 z-20 rounded-none border border-[#e5e5e5] bg-white/90 px-2 py-0.5 font-mono text-[10px] text-[#525252] shadow-sm dark:border-[#323744] dark:bg-[#14161b]/95 dark:text-[#b8bec9]"
            >
              Eski mumlar yükleniyor...
            </div>
          )}

          <ChartDrawingOverlay
            chart={chartState}
            priceSeries={priceSeriesState}
            containerEl={containerRef.current}
            bars={bars}
            intervalSeconds={intervalSeconds}
            timezone={timezone}
            isDark={isDark}
            drawings={drawingCtrl.drawings}
            activeTool={drawingCtrl.activeTool}
            selectedId={drawingCtrl.selectedId}
            magnetEnabled={drawingCtrl.magnetEnabled}
            drawingsHidden={drawingCtrl.drawingsHidden}
            drawingsLocked={drawingCtrl.drawingsLocked}
            defaultStyle={drawingCtrl.defaultStyle}
            onSelectTool={drawingCtrl.setActiveTool}
            onSelectDrawing={drawingCtrl.setSelectedId}
            onAddDrawing={drawingCtrl.addDrawing}
            onUpdateDrawingPoints={drawingCtrl.updateDrawingPoints}
            onSnapshotUndo={drawingCtrl.snapshotUndoBeforeDrag}
            onDeleteSelected={drawingCtrl.deleteSelected}
            onUndo={drawingCtrl.undo}
            onDraftCountChange={setDraftPointCount}
            finishPolylineSignal={finishPolylineSignal}
            cancelDraftSignal={cancelDraftSignal}
          />
        </div>
      </div>
    </div>
  );
}
