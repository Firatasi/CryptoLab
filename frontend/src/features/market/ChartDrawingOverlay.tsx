import { useCallback, useEffect, useRef, useState } from 'react';
import type { IChartApi, ISeriesApi, SeriesType } from 'lightweight-charts';
import { formatPrice, formatTimestamp, type TimezonePreference } from '@/shared/formatting/formatters';
import {
  clipInfiniteLine,
  computeFibExtensionLevels,
  computeFibRetracementLevels,
  computePositionRiskMetrics,
  dashArrayForStyle,
  formatDurationShort,
  getToolMeta,
  projectPointToScreen,
  screenToChartPoint,
  type ActiveDrawingTool,
  type ChartDrawing,
  type ChartPoint,
  type DrawingStyle,
  type DrawingToolId,
  type OhlcBarCoord,
  type ScreenPoint,
} from './chartDrawings';

export interface ChartDrawingOverlayProps {
  chart: IChartApi | null;
  priceSeries: ISeriesApi<SeriesType> | null;
  containerEl: HTMLDivElement | null;
  bars: readonly OhlcBarCoord[];
  intervalSeconds: number;
  timezone: TimezonePreference;
  isDark?: boolean;
  drawings: readonly ChartDrawing[];
  activeTool: DrawingToolId;
  selectedId: string | null;
  magnetEnabled: boolean;
  drawingsHidden: boolean;
  drawingsLocked: boolean;
  defaultStyle: DrawingStyle;
  onSelectTool: (tool: DrawingToolId) => void;
  onSelectDrawing: (id: string | null) => void;
  onAddDrawing: (drawing: Omit<ChartDrawing, 'id' | 'createdAt'>) => void;
  onUpdateDrawingPoints: (id: string, nextPoints: ChartPoint[]) => void;
  onSnapshotUndo: () => void;
  onDeleteSelected: () => void;
  onUndo: () => void;
  onDraftCountChange?: (count: number) => void;
  finishPolylineSignal?: number;
  cancelDraftSignal?: number;
}

type DragState =
  | { kind: 'HANDLE'; drawingId: string; pointIdx: number }
  | { kind: 'MOVE'; drawingId: string; startPoint: ChartPoint; origPoints: ChartPoint[] };

function formatChartPriceLabel(price: number): string {
  const abs = Math.abs(price);
  const decimals = abs >= 1000 ? 2 : abs >= 10 ? 3 : abs >= 1 ? 4 : 6;
  return formatPrice(String(price), decimals);
}

export function ChartDrawingOverlay({
  chart,
  priceSeries,
  containerEl,
  bars,
  intervalSeconds,
  timezone,
  isDark = false,
  drawings,
  activeTool,
  selectedId,
  magnetEnabled,
  drawingsHidden,
  drawingsLocked,
  defaultStyle,
  onSelectTool,
  onSelectDrawing,
  onAddDrawing,
  onUpdateDrawingPoints,
  onSnapshotUndo,
  onDeleteSelected,
  onUndo,
  onDraftCountChange,
  finishPolylineSignal,
  cancelDraftSignal,
}: ChartDrawingOverlayProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const textInputRef = useRef<HTMLInputElement | null>(null);
  const [, setRenderTick] = useState(0);
  const [paneSize, setPaneSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });

  const [draftPoints, setDraftPoints] = useState<ChartPoint[]>([]);
  const [cursorPoint, setCursorPoint] = useState<ChartPoint | null>(null);
  const [magnetRing, setMagnetRing] = useState<ScreenPoint | null>(null);
  const [brushPoints, setBrushPoints] = useState<ChartPoint[] | null>(null);
  const [dragState, setDragState] = useState<DragState | null>(null);
  const [pendingText, setPendingText] = useState<{
    point: ChartPoint;
    screen: ScreenPoint;
    value: string;
  } | null>(null);

  const pressOriginRef = useRef<{ x: number; y: number; point: ChartPoint } | null>(null);
  const lastBrushScreenRef = useRef<ScreenPoint | null>(null);

  const rafIdRef = useRef<number | null>(null);
  const scheduleRedraw = useCallback(() => {
    if (rafIdRef.current !== null) return;
    rafIdRef.current = window.requestAnimationFrame(() => {
      rafIdRef.current = null;
      if (chart) {
        try {
          const ps = chart.paneSize();
          if (ps.width > 0 && ps.height > 0) {
            setPaneSize((prev) =>
              prev.width === ps.width && prev.height === ps.height
                ? prev
                : { width: ps.width, height: ps.height },
            );
          }
        } catch {
          // Chart henüz sökülmüş olabilir
        }
      }
      setRenderTick((t) => (t + 1) % 100000);
    });
  }, [chart]);

  useEffect(() => {
    onDraftCountChange?.(draftPoints.length);
  }, [draftPoints.length, onDraftCountChange]);

  // Araç değişiminde yarım taslakları temizle
  useEffect(() => {
    setDraftPoints([]);
    setBrushPoints(null);
    setCursorPoint(null);
    setMagnetRing(null);
    setPendingText(null);
    pressOriginRef.current = null;
  }, [activeTool]);

  // Harici polyline tamamlama sinyali
  useEffect(() => {
    if (!finishPolylineSignal || activeTool !== 'POLYLINE' || draftPoints.length < 2) return;
    onAddDrawing({
      tool: 'POLYLINE',
      points: draftPoints,
      style: defaultStyle,
    });
    setDraftPoints([]);
    setCursorPoint(null);
  }, [finishPolylineSignal]); // eslint-disable-line react-hooks/exhaustive-deps

  // Harici taslak iptal sinyali
  useEffect(() => {
    if (!cancelDraftSignal) return;
    setDraftPoints([]);
    setBrushPoints(null);
    setCursorPoint(null);
    setPendingText(null);
  }, [cancelDraftSignal]);

  useEffect(() => {
    if (pendingText) {
      window.requestAnimationFrame(() => textInputRef.current?.focus());
    }
  }, [pendingText]);

  // Chart scroll/zoom/resize olaylarını çizim overlay'iyle senkronize tut
  useEffect(() => {
    if (!chart) return;
    scheduleRedraw();

    const ts = chart.timeScale();
    const handleRange = () => scheduleRedraw();
    const handleCrosshair = () => {
      if (drawings.length > 0 || activeTool !== 'SELECT') {
        scheduleRedraw();
      }
    };
    ts.subscribeVisibleLogicalRangeChange(handleRange);
    chart.subscribeCrosshairMove(handleCrosshair);

    const observer =
      containerEl && typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => scheduleRedraw())
        : null;
    if (observer && containerEl) {
      observer.observe(containerEl);
    }

    const handleContainerActivity = () => scheduleRedraw();
    const handleContainerMouseDown = (evt: MouseEvent) => {
      if (activeTool === 'SELECT' && !(evt.target as Element)?.closest?.('[data-drawing-id]')) {
        onSelectDrawing(null);
      }
    };
    containerEl?.addEventListener('wheel', handleContainerActivity, { passive: true });
    containerEl?.addEventListener('pointerup', handleContainerActivity);
    containerEl?.addEventListener('mousedown', handleContainerMouseDown);

    return () => {
      ts.unsubscribeVisibleLogicalRangeChange(handleRange);
      chart.unsubscribeCrosshairMove(handleCrosshair);
      observer?.disconnect();
      containerEl?.removeEventListener('wheel', handleContainerActivity);
      containerEl?.removeEventListener('pointerup', handleContainerActivity);
      containerEl?.removeEventListener('mousedown', handleContainerMouseDown);
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [activeTool, chart, containerEl, drawings.length, onSelectDrawing, scheduleRedraw]);

  // Data veya çizim listesi güncellendiğinde yeniden çiz
  useEffect(() => {
    scheduleRedraw();
  }, [bars, drawings, selectedId, drawingsHidden, scheduleRedraw]);

  // Klavye kısayolları (Delete, Backspace, Esc, Enter, Ctrl+Z)
  useEffect(() => {
    const handleKeyDown = (evt: KeyboardEvent) => {
      const target = evt.target as HTMLElement | null;
      const isEditingInput =
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);

      if (isEditingInput) {
        if (evt.key === 'Escape') {
          setPendingText(null);
        }
        return;
      }

      if ((evt.ctrlKey || evt.metaKey) && evt.key.toLowerCase() === 'z') {
        evt.preventDefault();
        onUndo();
        return;
      }

      if (evt.key === 'Escape') {
        if (draftPoints.length > 0 || brushPoints || pendingText) {
          setDraftPoints([]);
          setBrushPoints(null);
          setPendingText(null);
          return;
        }
        if (activeTool !== 'SELECT') {
          onSelectTool('SELECT');
          return;
        }
        if (selectedId) {
          onSelectDrawing(null);
        }
        return;
      }

      if (evt.key === 'Enter' && activeTool === 'POLYLINE' && draftPoints.length >= 2) {
        evt.preventDefault();
        onAddDrawing({
          tool: 'POLYLINE',
          points: draftPoints,
          style: defaultStyle,
        });
        setDraftPoints([]);
        setCursorPoint(null);
        return;
      }

      if ((evt.key === 'Delete' || evt.key === 'Backspace') && selectedId) {
        evt.preventDefault();
        onDeleteSelected();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    activeTool,
    brushPoints,
    defaultStyle,
    draftPoints,
    onAddDrawing,
    onDeleteSelected,
    onSelectDrawing,
    onSelectTool,
    onUndo,
    pendingText,
    selectedId,
  ]);

  const toDomain = useCallback(
    (clientX: number, clientY: number) => {
      if (!svgRef.current || !chart || !priceSeries) return null;
      const rect = svgRef.current.getBoundingClientRect();
      const x = clientX - rect.left;
      const y = clientY - rect.top;
      const res = screenToChartPoint(x, y, bars, chart, priceSeries, intervalSeconds, magnetEnabled);
      if (!res) return null;
      return {
        x,
        y,
        point: res.point,
        snappedScreen: res.snappedScreen,
      };
    },
    [bars, chart, intervalSeconds, magnetEnabled, priceSeries],
  );

  // Mevcut çizim tutamacı veya gövde taşıma (Window pointer listeners)
  useEffect(() => {
    if (!dragState) return;
    const handleMove = (evt: PointerEvent) => {
      const converted = toDomain(evt.clientX, evt.clientY);
      if (!converted) return;
      setMagnetRing(converted.snappedScreen);

      const target = drawings.find((d) => d.id === dragState.drawingId);
      if (!target) return;

      if (dragState.kind === 'HANDLE') {
        const nextPoints = target.points.map((p, idx) =>
          idx === dragState.pointIdx ? converted.point : p,
        );
        onUpdateDrawingPoints(target.id, nextPoints);
      } else {
        const dt = converted.point.time - dragState.startPoint.time;
        const dp = converted.point.price - dragState.startPoint.price;
        const nextPoints = dragState.origPoints.map((p) => ({
          time: p.time + dt,
          price: p.price + dp,
        }));
        onUpdateDrawingPoints(target.id, nextPoints);
      }
    };
    const handleUp = () => {
      setDragState(null);
      setMagnetRing(null);
    };
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };
  }, [dragState, drawings, onUpdateDrawingPoints, toDomain]);

  // Fırça (BRUSH) sürükleme pencere dinleyicisi
  useEffect(() => {
    if (!brushPoints || activeTool !== 'BRUSH') return;
    const handleMove = (evt: PointerEvent) => {
      const converted = toDomain(evt.clientX, evt.clientY);
      if (!converted) return;
      const last = lastBrushScreenRef.current;
      if (!last || Math.hypot(converted.x - last.x, converted.y - last.y) >= 4) {
        lastBrushScreenRef.current = { x: converted.x, y: converted.y };
        setBrushPoints((prev) => (prev ? [...prev, converted.point] : [converted.point]));
      }
    };
    const handleUp = () => {
      if (brushPoints && brushPoints.length >= 2) {
        onAddDrawing({
          tool: 'BRUSH',
          points: brushPoints,
          style: defaultStyle,
        });
      }
      setBrushPoints(null);
      lastBrushScreenRef.current = null;
    };
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };
  }, [activeTool, brushPoints, defaultStyle, onAddDrawing, toDomain]);

  if (!chart || !priceSeries || paneSize.width <= 0 || paneSize.height <= 0) {
    return null;
  }

  const createPositionBoxPoints = (entry: ChartPoint): ChartPoint[] => {
    let minLow = Number.POSITIVE_INFINITY;
    let maxHigh = Number.NEGATIVE_INFINITY;
    for (const b of bars) {
      if (b.low < minLow) minLow = b.low;
      if (b.high > maxHigh) maxHigh = b.high;
    }
    const span =
      Number.isFinite(minLow) && Number.isFinite(maxHigh) && maxHigh > minLow
        ? maxHigh - minLow
        : entry.price * 0.04;
    const baseUnit = Math.max(entry.price * 0.004, span * 0.14);
    const isLong = activeTool === 'LONG_POSITION';
    const targetPrice = isLong ? entry.price + baseUnit * 1.8 : Math.max(0, entry.price - baseUnit * 1.8);
    const stopPrice = isLong ? Math.max(0, entry.price - baseUnit) : entry.price + baseUnit;
    const endTime = entry.time + intervalSeconds * 12;
    return [
      entry,
      { time: endTime, price: targetPrice },
      { time: endTime, price: stopPrice },
    ];
  };

  const handleSvgPointerDown = (evt: React.PointerEvent<SVGSVGElement>) => {
    if (evt.button !== 0 || activeTool === 'SELECT') return;
    evt.stopPropagation();

    const converted = toDomain(evt.clientX, evt.clientY);
    if (!converted) return;

    if (activeTool === 'TEXT') {
      setPendingText({
        point: converted.point,
        screen: { x: converted.x, y: converted.y },
        value: '',
      });
      return;
    }

    if (activeTool === 'BRUSH') {
      lastBrushScreenRef.current = { x: converted.x, y: converted.y };
      setBrushPoints([converted.point]);
      return;
    }

    if (activeTool === 'LONG_POSITION' || activeTool === 'SHORT_POSITION') {
      onAddDrawing({
        tool: activeTool,
        points: createPositionBoxPoints(converted.point),
        style: defaultStyle,
      });
      return;
    }

    if (
      activeTool === 'HORIZONTAL_LINE' ||
      activeTool === 'HORIZONTAL_RAY' ||
      activeTool === 'VERTICAL_LINE'
    ) {
      onAddDrawing({
        tool: activeTool,
        points: [converted.point],
        style: defaultStyle,
      });
      return;
    }

    if (activeTool === 'POLYLINE') {
      setDraftPoints((prev) => [...prev, converted.point]);
      setCursorPoint(converted.point);
      return;
    }

    // 2 veya 3 noktalı araçlar: tık-tık ve sürükle-bırak destekli
    if (draftPoints.length === 0) {
      pressOriginRef.current = { x: converted.x, y: converted.y, point: converted.point };
      setDraftPoints([converted.point]);
      setCursorPoint(converted.point);
      return;
    }

    const meta = getToolMeta(activeTool);
    const nextPts = [...draftPoints, converted.point];
    if (nextPts.length >= meta.requiredPoints) {
      onAddDrawing({
        tool: activeTool,
        points: nextPts,
        style: defaultStyle,
      });
      setDraftPoints([]);
      setCursorPoint(null);
      pressOriginRef.current = null;
    } else {
      setDraftPoints(nextPts);
    }
  };

  const handleSvgPointerMove = (evt: React.PointerEvent<SVGSVGElement>) => {
    if (activeTool === 'SELECT') return;
    const converted = toDomain(evt.clientX, evt.clientY);
    if (!converted) return;
    setCursorPoint(converted.point);
    setMagnetRing(converted.snappedScreen);
  };

  const handleSvgPointerUp = (evt: React.PointerEvent<SVGSVGElement>) => {
    if (activeTool === 'SELECT' || !pressOriginRef.current) return;
    const origin = pressOriginRef.current;
    pressOriginRef.current = null;
    const converted = toDomain(evt.clientX, evt.clientY);
    if (!converted) return;

    const meta = getToolMeta(activeTool);
    if (meta.requiredPoints === 2 && draftPoints.length === 1) {
      const dist = Math.hypot(converted.x - origin.x, converted.y - origin.y);
      if (dist > 14) {
        onAddDrawing({
          tool: activeTool as ActiveDrawingTool,
          points: [draftPoints[0], converted.point],
          style: defaultStyle,
        });
        setDraftPoints([]);
        setCursorPoint(null);
      }
    }
  };

  const handleSvgDoubleClick = () => {
    if (activeTool === 'POLYLINE' && draftPoints.length >= 2) {
      onAddDrawing({
        tool: 'POLYLINE',
        points: draftPoints,
        style: defaultStyle,
      });
      setDraftPoints([]);
      setCursorPoint(null);
    }
  };

  const handleSvgWheel = (evt: React.WheelEvent<SVGSVGElement>) => {
    if (activeTool === 'SELECT') return;
    const ts = chart.timeScale();
    const range = ts.getVisibleLogicalRange();
    if (!range) return;
    const span = range.to - range.from;
    const factor = evt.deltaY > 0 ? 1.12 : 0.89;
    const nextSpan = Math.max(8, Math.min(bars.length + 120, span * factor));
    const center = range.to;
    ts.setVisibleLogicalRange({
      from: center - nextSpan,
      to: center,
    });
    scheduleRedraw();
  };

  const proj = (pt: ChartPoint): ScreenPoint | null =>
    projectPointToScreen(pt, bars, chart, priceSeries, intervalSeconds);

  const renderDrawing = (
    drawing: ChartDrawing,
    isDraft: boolean,
  ): React.ReactNode => {
    const isSelected = !isDraft && drawing.id === selectedId;
    const canInteract = !isDraft && activeTool === 'SELECT' && !drawingsHidden;
    const isLocked = Boolean(drawing.locked || drawingsLocked);
    const { color: rawColor, lineWidth, lineStyle, fillOpacity } = drawing.style;
    const color =
      isDark && rawColor.toLowerCase() === '#0f172a' ? '#e2e8f0' : rawColor;
    const dash = dashArrayForStyle(lineStyle, lineWidth);
    const screenPts = drawing.points.map(proj);

    const startBodyDrag = (evt: React.PointerEvent) => {
      if (!canInteract) return;
      evt.stopPropagation();
      onSelectDrawing(drawing.id);
      if (isLocked) return;
      const converted = toDomain(evt.clientX, evt.clientY);
      if (!converted) return;
      onSnapshotUndo();
      setDragState({
        kind: 'MOVE',
        drawingId: drawing.id,
        startPoint: converted.point,
        origPoints: drawing.points,
      });
    };

    const renderHandles = (indices?: number[]) => {
      if (!isSelected || isLocked) return null;
      const list = indices ?? screenPts.map((_, idx) => idx);
      return list.map((idx) => {
        const sp = screenPts[idx];
        if (!sp) return null;
        return (
          <circle
            key={`h-${drawing.id}-${idx}`}
            cx={sp.x}
            cy={sp.y}
            r={5.5}
            fill="#ffffff"
            stroke={color}
            strokeWidth={2}
            style={{ pointerEvents: 'all', cursor: 'grab' }}
            onPointerDown={(e) => {
              e.stopPropagation();
              onSelectDrawing(drawing.id);
              onSnapshotUndo();
              setDragState({
                kind: 'HANDLE',
                drawingId: drawing.id,
                pointIdx: idx,
              });
            }}
          />
        );
      });
    };

    let shapeBody: React.ReactNode = null;
    const p0 = screenPts[0];
    const p1 = screenPts[1];
    const p2 = screenPts[2];

    switch (drawing.tool) {
      case 'TREND_LINE':
      case 'RAY':
      case 'EXTENDED_LINE':
      case 'ARROW_LINE': {
        if (!p0 || !p1) break;
        const mode =
          drawing.tool === 'RAY'
            ? 'RAY'
            : drawing.tool === 'EXTENDED_LINE'
              ? 'EXTENDED'
              : 'SEGMENT';
        const clipped = clipInfiniteLine(p0, p1, paneSize.width, paneSize.height, mode);
        if (!clipped) break;

        let arrowHead: React.ReactNode = null;
        if (drawing.tool === 'ARROW_LINE') {
          const angle = Math.atan2(p1.y - p0.y, p1.x - p0.x);
          const len = 10 + lineWidth * 1.5;
          const a1 = {
            x: p1.x - len * Math.cos(angle - Math.PI / 6),
            y: p1.y - len * Math.sin(angle - Math.PI / 6),
          };
          const a2 = {
            x: p1.x - len * Math.cos(angle + Math.PI / 6),
            y: p1.y - len * Math.sin(angle + Math.PI / 6),
          };
          arrowHead = (
            <polygon points={`${p1.x},${p1.y} ${a1.x},${a1.y} ${a2.x},${a2.y}`} fill={color} />
          );
        }

        const dp = drawing.points[1].price - drawing.points[0].price;
        const pct = drawing.points[0].price > 0 ? (dp / drawing.points[0].price) * 100 : 0;

        shapeBody = (
          <>
            <line
              x1={clipped.a.x}
              y1={clipped.a.y}
              x2={clipped.b.x}
              y2={clipped.b.y}
              stroke="transparent"
              strokeWidth={14}
            />
            <line
              x1={clipped.a.x}
              y1={clipped.a.y}
              x2={clipped.b.x}
              y2={clipped.b.y}
              stroke={color}
              strokeWidth={lineWidth}
              strokeDasharray={dash}
              strokeLinecap="round"
            />
            {arrowHead}
            {(isDraft || isSelected) && (
              <g transform={`translate(${(p0.x + p1.x) / 2}, ${(p0.y + p1.y) / 2 - 14})`}>
                <rect x={-46} y={-10} width={92} height={18} rx={2} fill="#0f172a" fillOpacity={0.86} />
                <text
                  x={0}
                  y={3}
                  textAnchor="middle"
                  fill="#ffffff"
                  fontSize={10}
                  fontFamily="JetBrains Mono, monospace"
                >
                  {pct >= 0 ? '+' : ''}
                  {pct.toFixed(2)}%
                </text>
              </g>
            )}
          </>
        );
        break;
      }

      case 'HORIZONTAL_LINE':
      case 'HORIZONTAL_RAY': {
        if (!p0) break;
        const startX = drawing.tool === 'HORIZONTAL_RAY' ? Math.max(0, p0.x) : 0;
        const label = formatChartPriceLabel(drawing.points[0].price);
        const tagW = Math.max(58, label.length * 6.8 + 12);
        shapeBody = (
          <>
            <line x1={startX} y1={p0.y} x2={paneSize.width} y2={p0.y} stroke="transparent" strokeWidth={14} />
            <line
              x1={startX}
              y1={p0.y}
              x2={paneSize.width}
              y2={p0.y}
              stroke={color}
              strokeWidth={lineWidth}
              strokeDasharray={dash}
            />
            <g transform={`translate(${Math.max(4, paneSize.width - tagW - 4)}, ${p0.y - 9})`}>
              <rect width={tagW} height={18} rx={2} fill={color} />
              <text
                x={tagW / 2}
                y={12.5}
                textAnchor="middle"
                fill="#ffffff"
                fontSize={10}
                fontWeight={600}
                fontFamily="JetBrains Mono, monospace"
              >
                {label}
              </text>
            </g>
          </>
        );
        break;
      }

      case 'VERTICAL_LINE': {
        if (!p0) break;
        const label = formatTimestamp(new Date(drawing.points[0].time * 1000).toISOString(), timezone);
        const shortLabel = label.slice(0, 17);
        const tagW = Math.max(82, shortLabel.length * 6.2 + 12);
        shapeBody = (
          <>
            <line x1={p0.x} y1={0} x2={p0.x} y2={paneSize.height} stroke="transparent" strokeWidth={14} />
            <line
              x1={p0.x}
              y1={0}
              x2={p0.x}
              y2={paneSize.height}
              stroke={color}
              strokeWidth={lineWidth}
              strokeDasharray={dash}
            />
            <g transform={`translate(${Math.min(Math.max(4, p0.x - tagW / 2), Math.max(4, paneSize.width - tagW - 4))}, ${Math.max(4, paneSize.height - 22)})`}>
              <rect width={tagW} height={18} rx={2} fill={color} />
              <text
                x={tagW / 2}
                y={12.5}
                textAnchor="middle"
                fill="#ffffff"
                fontSize={9.5}
                fontWeight={600}
                fontFamily="JetBrains Mono, monospace"
              >
                {shortLabel}
              </text>
            </g>
          </>
        );
        break;
      }

      case 'PARALLEL_CHANNEL': {
        if (!p0 || !p1) break;
        const ptA = drawing.points[0];
        const ptB = drawing.points[1];
        const ptC = drawing.points[2] ?? (cursorPoint ?? ptB);
        const tSpan = ptB.time - ptA.time;
        const baseAtC =
          Math.abs(tSpan) > 0
            ? ptA.price + ((ptC.time - ptA.time) / tSpan) * (ptB.price - ptA.price)
            : ptA.price;
        const dPrice = ptC.price - baseAtC;

        const q0 = proj({ time: ptA.time, price: ptA.price + dPrice });
        const q1 = proj({ time: ptB.time, price: ptB.price + dPrice });
        const m0 = proj({ time: ptA.time, price: ptA.price + dPrice * 0.5 });
        const m1 = proj({ time: ptB.time, price: ptB.price + dPrice * 0.5 });
        if (!q0 || !q1 || !m0 || !m1) break;

        shapeBody = (
          <>
            <polygon
              points={`${p0.x},${p0.y} ${p1.x},${p1.y} ${q1.x},${q1.y} ${q0.x},${q0.y}`}
              fill={color}
              fillOpacity={fillOpacity}
            />
            <line x1={p0.x} y1={p0.y} x2={p1.x} y2={p1.y} stroke={color} strokeWidth={lineWidth} strokeDasharray={dash} />
            <line x1={q0.x} y1={q0.y} x2={q1.x} y2={q1.y} stroke={color} strokeWidth={lineWidth} strokeDasharray={dash} />
            <line
              x1={m0.x}
              y1={m0.y}
              x2={m1.x}
              y2={m1.y}
              stroke={color}
              strokeWidth={1}
              strokeDasharray="4,4"
              strokeOpacity={0.85}
            />
          </>
        );
        break;
      }

      case 'FIB_RETRACEMENT': {
        if (!p0 || !p1) break;
        const xLeft = Math.min(p0.x, p1.x);
        const xRight = Math.max(p0.x, p1.x);
        const width = Math.max(36, xRight - xLeft);
        const levels = computeFibRetracementLevels(drawing.points[0], drawing.points[1]);

        shapeBody = (
          <>
            {/* Çapraz referans kılavuz çizgisi */}
            <line
              x1={p0.x}
              y1={p0.y}
              x2={p1.x}
              y2={p1.y}
              stroke={color}
              strokeWidth={1}
              strokeDasharray="4,4"
              strokeOpacity={0.6}
            />
            {levels.map((lvl, idx) => {
              const y = priceSeries.priceToCoordinate(lvl.price);
              if (y === null || !Number.isFinite(y)) return null;
              const nextLvl = levels[idx + 1];
              const yNext = nextLvl ? priceSeries.priceToCoordinate(nextLvl.price) : null;
              const bandTop = yNext !== null ? Math.min(y, yNext) : y;
              const bandH = yNext !== null ? Math.abs(yNext - y) : 0;
              return (
                <g key={lvl.ratio}>
                  {yNext !== null && bandH > 0.5 && (
                    <rect
                      x={xLeft}
                      y={bandTop}
                      width={width}
                      height={bandH}
                      fill={lvl.color}
                      fillOpacity={lvl.ratio === 0.5 || lvl.ratio === 0.618 ? 0.11 : 0.055}
                    />
                  )}
                  <line
                    x1={xLeft}
                    y1={y}
                    x2={xLeft + width}
                    y2={y}
                    stroke={lvl.color}
                    strokeWidth={lvl.ratio === 0.618 || lvl.ratio === 0.5 ? 1.6 : 1.1}
                  />
                  <text
                    x={xLeft + 4}
                    y={y - 3}
                    fill={lvl.color}
                    fontSize={9.5}
                    fontWeight={lvl.ratio === 0.618 ? 700 : 600}
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {lvl.ratio} ({formatChartPriceLabel(lvl.price)})
                  </text>
                </g>
              );
            })}
          </>
        );
        break;
      }

      case 'FIB_EXTENSION': {
        if (!p0 || !p1) break;
        const ptC = drawing.points[2] ?? (cursorPoint ?? drawing.points[1]);
        const spC = p2 ?? proj(ptC);
        if (!spC) break;
        const xLeft = Math.min(p0.x, p1.x, spC.x);
        const xRight = Math.max(p0.x, p1.x, spC.x, xLeft + 140);
        const levels = computeFibExtensionLevels(drawing.points[0], drawing.points[1], ptC);

        shapeBody = (
          <>
            <polyline
              points={`${p0.x},${p0.y} ${p1.x},${p1.y} ${spC.x},${spC.y}`}
              fill="none"
              stroke={color}
              strokeWidth={1.2}
              strokeDasharray="4,4"
              strokeOpacity={0.75}
            />
            {levels.map((lvl) => {
              const y = priceSeries.priceToCoordinate(lvl.price);
              if (y === null || !Number.isFinite(y)) return null;
              return (
                <g key={lvl.ratio}>
                  <line
                    x1={spC.x}
                    y1={y}
                    x2={xRight}
                    y2={y}
                    stroke={lvl.color}
                    strokeWidth={lvl.ratio === 1 || lvl.ratio === 1.618 ? 1.6 : 1.1}
                  />
                  <text
                    x={xRight - 4}
                    y={y - 3}
                    textAnchor="end"
                    fill={lvl.color}
                    fontSize={9.5}
                    fontWeight={600}
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {lvl.ratio} ({formatChartPriceLabel(lvl.price)})
                  </text>
                </g>
              );
            })}
          </>
        );
        break;
      }

      case 'RECTANGLE': {
        if (!p0 || !p1) break;
        const rx = Math.min(p0.x, p1.x);
        const ry = Math.min(p0.y, p1.y);
        const rw = Math.max(2, Math.abs(p1.x - p0.x));
        const rh = Math.max(2, Math.abs(p1.y - p0.y));
        shapeBody = (
          <rect
            x={rx}
            y={ry}
            width={rw}
            height={rh}
            fill={color}
            fillOpacity={fillOpacity}
            stroke={color}
            strokeWidth={lineWidth}
            strokeDasharray={dash}
          />
        );
        break;
      }

      case 'ELLIPSE': {
        if (!p0 || !p1) break;
        const cx = (p0.x + p1.x) / 2;
        const cy = (p0.y + p1.y) / 2;
        const rx = Math.max(2, Math.abs(p1.x - p0.x) / 2);
        const ry = Math.max(2, Math.abs(p1.y - p0.y) / 2);
        shapeBody = (
          <ellipse
            cx={cx}
            cy={cy}
            rx={rx}
            ry={ry}
            fill={color}
            fillOpacity={fillOpacity}
            stroke={color}
            strokeWidth={lineWidth}
            strokeDasharray={dash}
          />
        );
        break;
      }

      case 'POLYLINE':
      case 'BRUSH': {
        const valid = screenPts.filter((p): p is ScreenPoint => p !== null);
        if (valid.length < 2) break;
        const dAttr = valid.map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x} ${pt.y}`).join(' ');
        shapeBody = (
          <>
            <path d={dAttr} fill="none" stroke="transparent" strokeWidth={14} />
            <path
              d={dAttr}
              fill="none"
              stroke={color}
              strokeWidth={lineWidth}
              strokeDasharray={drawing.tool === 'BRUSH' ? undefined : dash}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            {drawing.tool === 'POLYLINE' &&
              valid.map((pt, idx) => (
                <g key={idx}>
                  <circle cx={pt.x} cy={pt.y} r={3} fill={color} />
                  <text
                    x={pt.x + 6}
                    y={pt.y - 6}
                    fill={color}
                    fontSize={9}
                    fontWeight={700}
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {idx + 1}
                  </text>
                </g>
              ))}
          </>
        );
        break;
      }

      case 'LONG_POSITION':
      case 'SHORT_POSITION': {
        if (!p0 || !p1 || !p2) break;
        const entryPt = drawing.points[0];
        const targetPt = drawing.points[1];
        const stopPt = drawing.points[2];
        const metrics = computePositionRiskMetrics(drawing.tool, entryPt, targetPt, stopPt);

        const xLeft = Math.min(p0.x, Math.max(p1.x, p2.x));
        const xRight = Math.max(p0.x + 50, p1.x, p2.x);
        const boxW = Math.max(60, xRight - xLeft);

        const profitTop = Math.min(p0.y, p1.y);
        const profitH = Math.max(4, Math.abs(p1.y - p0.y));
        const stopTop = Math.min(p0.y, p2.y);
        const stopH = Math.max(4, Math.abs(p2.y - p0.y));

        const rrText = metrics.rrRatio !== null ? `1 : ${metrics.rrRatio.toFixed(2)}` : '—';
        shapeBody = (
          <>
            {/* Kâr Bölgesi (Yeşil) */}
            <rect
              x={xLeft}
              y={profitTop}
              width={boxW}
              height={profitH}
              fill="#16a34a"
              fillOpacity={0.18}
              stroke="#16a34a"
              strokeWidth={1.2}
            />
            {/* Zarar Bölgesi (Kırmızı) */}
            <rect
              x={xLeft}
              y={stopTop}
              width={boxW}
              height={stopH}
              fill="#dc2626"
              fillOpacity={0.18}
              stroke="#dc2626"
              strokeWidth={1.2}
            />
            {/* Giriş Çizgisi */}
            <line
              x1={xLeft}
              y1={p0.y}
              x2={xLeft + boxW}
              y2={p0.y}
              stroke={isDark ? '#e5e7eb' : '#181b21'}
              strokeWidth={1.6}
            />

            {/* Hedef Etiketi */}
            <g transform={`translate(${xLeft + 4}, ${metrics.isLong ? profitTop + 3 : profitTop + profitH - 20})`}>
              <rect width={Math.min(boxW - 8, 178)} height={17} rx={2} fill="#16a34a" fillOpacity={0.92} />
              <text x={6} y={12} fill="#ffffff" fontSize={9.5} fontWeight={600} fontFamily="JetBrains Mono, monospace">
                TP: {formatChartPriceLabel(metrics.targetPrice)} ({metrics.rewardPct >= 0 ? '+' : ''}{metrics.rewardPct.toFixed(2)}%)
              </text>
            </g>

            {/* Risk / Ödül Rozeti */}
            <g transform={`translate(${xLeft + 4}, ${p0.y - 9})`}>
              <rect width={Math.min(boxW - 8, 168)} height={18} rx={2} fill="#181b21" fillOpacity={0.92} />
              <text x={6} y={12.5} fill="#ffffff" fontSize={9.5} fontWeight={700} fontFamily="JetBrains Mono, monospace">
                {metrics.isLong ? 'LONG' : 'SHORT'} · R:R {rrText}
              </text>
            </g>

            {/* Stop Etiketi */}
            <g transform={`translate(${xLeft + 4}, ${metrics.isLong ? stopTop + stopH - 20 : stopTop + 3})`}>
              <rect width={Math.min(boxW - 8, 178)} height={17} rx={2} fill="#dc2626" fillOpacity={0.92} />
              <text x={6} y={12} fill="#ffffff" fontSize={9.5} fontWeight={600} fontFamily="JetBrains Mono, monospace">
                SL: {formatChartPriceLabel(metrics.stopPrice)} (-{Math.abs(metrics.riskPct).toFixed(2)}%)
              </text>
            </g>
          </>
        );
        break;
      }

      case 'PRICE_RANGE': {
        if (!p0 || !p1) break;
        const rx = Math.min(p0.x, p1.x);
        const ry = Math.min(p0.y, p1.y);
        const rw = Math.max(2, Math.abs(p1.x - p0.x));
        const rh = Math.max(2, Math.abs(p1.y - p0.y));
        const dp = drawing.points[1].price - drawing.points[0].price;
        const pct = drawing.points[0].price > 0 ? (dp / drawing.points[0].price) * 100 : 0;
        const dt = drawing.points[1].time - drawing.points[0].time;
        const barCount = Math.max(1, Math.round(Math.abs(dt) / Math.max(1, intervalSeconds)));
        const positive = dp >= 0;
        const tone = positive ? '#16a34a' : '#dc2626';
        const label = `${positive ? '+' : ''}${formatChartPriceLabel(dp)} (${positive ? '+' : ''}${pct.toFixed(2)}%) · ${barCount} bar (${formatDurationShort(dt)})`;
        const boxW = Math.max(180, label.length * 6.2 + 16);

        shapeBody = (
          <>
            <rect
              x={rx}
              y={ry}
              width={rw}
              height={rh}
              fill={tone}
              fillOpacity={0.14}
              stroke={tone}
              strokeWidth={1.25}
            />
            <line x1={rx + rw / 2} y1={p0.y} x2={rx + rw / 2} y2={p1.y} stroke={tone} strokeWidth={1.2} strokeDasharray="3,3" />
            <line x1={p0.x} y1={ry + rh / 2} x2={p1.x} y2={ry + rh / 2} stroke={tone} strokeWidth={1.2} strokeDasharray="3,3" />
            <g transform={`translate(${Math.min(Math.max(4, rx + rw / 2 - boxW / 2), Math.max(4, paneSize.width - boxW - 4))}, ${Math.max(6, ry - 24)})`}>
              <rect width={boxW} height={20} rx={2} fill={tone} />
              <text
                x={boxW / 2}
                y={13.5}
                textAnchor="middle"
                fill="#ffffff"
                fontSize={10}
                fontWeight={600}
                fontFamily="JetBrains Mono, monospace"
              >
                {label}
              </text>
            </g>
          </>
        );
        break;
      }

      case 'TEXT': {
        if (!p0) break;
        const content = drawing.text?.trim() || 'Not';
        const tagW = Math.max(44, content.length * 7 + 16);
        shapeBody = (
          <g transform={`translate(${p0.x}, ${p0.y - 12})`}>
            <rect
              x={0}
              y={0}
              width={tagW}
              height={22}
              rx={2}
              fill={isDark ? '#181b21' : '#ffffff'}
              stroke={color}
              strokeWidth={isSelected ? 2 : 1.25}
            />
            <text
              x={8}
              y={14.5}
              fill={color}
              fontSize={11}
              fontWeight={600}
              fontFamily="JetBrains Mono, monospace"
            >
              {content}
            </text>
          </g>
        );
        break;
      }
    }

    if (!shapeBody) return null;

    return (
      <g
        key={drawing.id}
        data-drawing-id={drawing.id}
        style={{
          pointerEvents: canInteract ? 'all' : 'none',
          cursor: canInteract ? (isLocked ? 'default' : 'move') : undefined,
        }}
        onPointerDown={startBodyDrag}
      >
        {shapeBody}
        {renderHandles()}
      </g>
    );
  };

  // Canlı taslak önizlemesi
  let previewDrawing: ChartDrawing | null = null;
  if (brushPoints && brushPoints.length >= 2) {
    previewDrawing = {
      id: '__draft-brush',
      tool: 'BRUSH',
      points: brushPoints,
      style: defaultStyle,
      createdAt: 0,
    };
  } else if (activeTool !== 'SELECT' && draftPoints.length > 0 && cursorPoint) {
    previewDrawing = {
      id: '__draft-shape',
      tool: activeTool as ActiveDrawingTool,
      points: [...draftPoints, cursorPoint],
      style: defaultStyle,
      createdAt: 0,
    };
  }

  return (
    <div
      className="pointer-events-none absolute left-0 top-0 z-10 overflow-hidden"
      style={{ width: `${paneSize.width}px`, height: `${paneSize.height}px` }}
    >
      <svg
        ref={svgRef}
        data-testid="chart-drawing-svg"
        width={paneSize.width}
        height={paneSize.height}
        className={activeTool === 'SELECT' ? 'pointer-events-none block' : 'pointer-events-auto block cursor-crosshair'}
        onPointerDown={handleSvgPointerDown}
        onPointerMove={handleSvgPointerMove}
        onPointerUp={handleSvgPointerUp}
        onDoubleClick={handleSvgDoubleClick}
        onWheel={handleSvgWheel}
      >
        {!drawingsHidden && drawings.map((d) => renderDrawing(d, false))}
        {previewDrawing && renderDrawing(previewDrawing, true)}

        {/* Mıknatıs OHLC Yakalama Halkası */}
        {magnetRing && (
          <g className="pointer-events-none">
            <circle cx={magnetRing.x} cy={magnetRing.y} r={6} fill="none" stroke="#2563eb" strokeWidth={1.6} />
            <circle cx={magnetRing.x} cy={magnetRing.y} r={2.2} fill="#2563eb" />
          </g>
        )}
      </svg>

      {/* Grafik İçi Satır İçi Metin Girişi */}
      {pendingText && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (pendingText.value.trim()) {
              onAddDrawing({
                tool: 'TEXT',
                points: [pendingText.point],
                text: pendingText.value.trim(),
                style: defaultStyle,
              });
            }
            setPendingText(null);
          }}
          className="pointer-events-auto absolute z-30 flex items-center gap-1 border border-[#0a0a0a] bg-white p-1 shadow-md"
          style={{
            left: `${Math.min(Math.max(8, pendingText.screen.x), Math.max(8, paneSize.width - 230))}px`,
            top: `${Math.min(Math.max(8, pendingText.screen.y - 16), Math.max(8, paneSize.height - 40))}px`,
          }}
        >
          <input
            ref={textInputRef}
            type="text"
            maxLength={64}
            placeholder="Not metni yazın..."
            value={pendingText.value}
            onChange={(e) =>
              setPendingText((prev) => (prev ? { ...prev, value: e.target.value } : null))
            }
            className="h-6 w-40 border border-[#d4d4d4] px-1.5 font-mono text-[11px] text-[#0a0a0a] focus:border-[#0a0a0a] focus:outline-none"
          />
          <button
            type="submit"
            className="bg-[#0a0a0a] px-2 py-0.5 font-mono text-[10px] font-semibold text-white"
          >
            Ekle
          </button>
          <button
            type="button"
            onClick={() => setPendingText(null)}
            className="border border-[#e5e5e5] px-1.5 py-0.5 font-mono text-[10px] text-[#525252]"
          >
            İptal
          </button>
        </form>
      )}
    </div>
  );
}
