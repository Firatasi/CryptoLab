import { useCallback, useEffect, useState } from 'react';
import {
  createDrawingId,
  DEFAULT_DRAWING_STYLE,
  loadDrawingsForSymbol,
  saveDrawingsForSymbol,
  subscribeDrawingsSync,
  type ChartDrawing,
  type DrawingStyle,
  type DrawingToolId,
} from './chartDrawings';

const MAX_UNDO_STEPS = 30;

export function useChartDrawingsController(symbol: string | null | undefined) {
  const normalizedSymbol = (symbol ?? 'BTCUSDT').trim().toUpperCase() || 'BTCUSDT';

  const [drawings, setDrawings] = useState<ChartDrawing[]>(() =>
    loadDrawingsForSymbol(normalizedSymbol),
  );
  const [undoStack, setUndoStack] = useState<ChartDrawing[][]>([]);
  const [activeTool, setActiveTool] = useState<DrawingToolId>('SELECT');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [magnetEnabled, setMagnetEnabled] = useState<boolean>(false);
  const [keepTool, setKeepTool] = useState<boolean>(false);
  const [drawingsHidden, setDrawingsHidden] = useState<boolean>(false);
  const [drawingsLocked, setDrawingsLocked] = useState<boolean>(false);
  const [defaultStyle, setDefaultStyle] = useState<DrawingStyle>(DEFAULT_DRAWING_STYLE);

  useEffect(() => {
    setDrawings(loadDrawingsForSymbol(normalizedSymbol));
    setUndoStack([]);
    setSelectedId(null);
    return subscribeDrawingsSync(normalizedSymbol, (synced) => {
      setDrawings(synced);
    });
  }, [normalizedSymbol]);

  const commitDrawings = useCallback(
    (updater: ChartDrawing[] | ((prev: ChartDrawing[]) => ChartDrawing[]), recordUndo = true) => {
      setDrawings((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater;
        if (recordUndo) {
          setUndoStack((stack) => [...stack.slice(-(MAX_UNDO_STEPS - 1)), prev]);
        }
        saveDrawingsForSymbol(normalizedSymbol, next);
        return next;
      });
    },
    [normalizedSymbol],
  );

  const addDrawing = useCallback(
    (drawingWithoutId: Omit<ChartDrawing, 'id' | 'createdAt'>) => {
      const created: ChartDrawing = {
        ...drawingWithoutId,
        id: createDrawingId(),
        createdAt: Date.now(),
      };
      commitDrawings((prev) => [...prev, created]);
      setSelectedId(created.id);
      if (!keepTool) {
        setActiveTool('SELECT');
      }
      return created.id;
    },
    [commitDrawings, keepTool],
  );

  const updateDrawingPoints = useCallback(
    (id: string, nextPoints: ChartDrawing['points'], recordUndo = false) => {
      commitDrawings(
        (prev) => prev.map((d) => (d.id === id ? { ...d, points: nextPoints } : d)),
        recordUndo,
      );
    },
    [commitDrawings],
  );

  const snapshotUndoBeforeDrag = useCallback(() => {
    setUndoStack((stack) => [...stack.slice(-(MAX_UNDO_STEPS - 1)), drawings]);
  }, [drawings]);

  const updateStyle = useCallback(
    (patch: Partial<DrawingStyle>) => {
      setDefaultStyle((prev) => ({ ...prev, ...patch }));
      if (selectedId) {
        commitDrawings((prev) =>
          prev.map((d) => (d.id === selectedId ? { ...d, style: { ...d.style, ...patch } } : d)),
        );
      }
    },
    [commitDrawings, selectedId],
  );

  const toggleSelectedLock = useCallback(() => {
    if (!selectedId) return;
    commitDrawings((prev) =>
      prev.map((d) => (d.id === selectedId ? { ...d, locked: !d.locked } : d)),
    );
  }, [commitDrawings, selectedId]);

  const deleteSelected = useCallback(() => {
    if (!selectedId) return;
    const target = drawings.find((d) => d.id === selectedId);
    if (!target || target.locked || drawingsLocked) return;
    commitDrawings((prev) => prev.filter((d) => d.id !== selectedId));
    setSelectedId(null);
  }, [commitDrawings, drawings, drawingsLocked, selectedId]);

  const clearAll = useCallback(() => {
    if (drawings.length === 0) return;
    commitDrawings([]);
    setSelectedId(null);
  }, [commitDrawings, drawings.length]);

  const undo = useCallback(() => {
    setUndoStack((stack) => {
      if (stack.length === 0) return stack;
      const previous = stack[stack.length - 1];
      setDrawings(previous);
      saveDrawingsForSymbol(normalizedSymbol, previous);
      setSelectedId(null);
      return stack.slice(0, -1);
    });
  }, [normalizedSymbol]);

  const selectedDrawing = drawings.find((d) => d.id === selectedId) ?? null;

  return {
    drawings,
    activeTool,
    setActiveTool,
    selectedId,
    setSelectedId,
    selectedDrawing,
    magnetEnabled,
    toggleMagnet: () => setMagnetEnabled((v) => !v),
    keepTool,
    toggleKeepTool: () => setKeepTool((v) => !v),
    drawingsHidden,
    toggleHidden: () => setDrawingsHidden((v) => !v),
    drawingsLocked,
    toggleLocked: () => setDrawingsLocked((v) => !v),
    defaultStyle,
    updateStyle,
    addDrawing,
    updateDrawingPoints,
    snapshotUndoBeforeDrag,
    toggleSelectedLock,
    deleteSelected,
    clearAll,
    undo,
    canUndo: undoStack.length > 0,
  };
}
