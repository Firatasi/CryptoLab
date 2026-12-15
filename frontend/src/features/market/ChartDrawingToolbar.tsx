import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  Check,
  ChevronRight,
  Circle,
  Eraser,
  Eye,
  EyeOff,
  Lock,
  Magnet,
  Minus,
  MousePointer,
  MoveHorizontal,
  MoveVertical,
  Paintbrush,
  Palette,
  Pin,
  Ruler,
  Shuffle,
  SlidersHorizontal,
  Square,
  Trash2,
  TrendingDown,
  TrendingUp,
  Type,
  Undo2,
  Unlock,
} from 'lucide-react';
import { cn } from '@/shared/ui/cn';
import {
  DRAWING_COLORS,
  DRAWING_TOOL_METAS,
  generateRandomDrawingColor,
  getToolMeta,
  type ActiveDrawingTool,
  type ChartDrawing,
  type DrawingStyle,
  type DrawingToolId,
  type LineDashStyle,
  type ToolCategory,
} from './chartDrawings';

const TOOL_GROUPS: readonly {
  category: Exclude<ToolCategory, 'CURSOR' | 'TEXT'>;
  title: string;
  tools: readonly ActiveDrawingTool[];
}[] = [
  {
    category: 'LINES',
    title: 'Çizgi ve Kanal Araçları',
    tools: [
      'TREND_LINE',
      'RAY',
      'EXTENDED_LINE',
      'ARROW_LINE',
      'HORIZONTAL_LINE',
      'HORIZONTAL_RAY',
      'VERTICAL_LINE',
      'PARALLEL_CHANNEL',
    ],
  },
  {
    category: 'FIB',
    title: 'Fibonacci Araçları',
    tools: ['FIB_RETRACEMENT', 'FIB_EXTENSION'],
  },
  {
    category: 'SHAPES',
    title: 'Şekiller, Bölge ve Fırça',
    tools: ['RECTANGLE', 'ELLIPSE', 'POLYLINE', 'BRUSH'],
  },
  {
    category: 'TRADING',
    title: 'Pozisyon R:R ve Ölçüm',
    tools: ['LONG_POSITION', 'SHORT_POSITION', 'PRICE_RANGE'],
  },
];

export function DrawingToolIcon({ tool, className = 'h-4 w-4' }: { tool: DrawingToolId; className?: string }) {
  switch (tool) {
    case 'SELECT':
      return <MousePointer className={className} aria-hidden="true" />;
    case 'TREND_LINE':
      return <TrendingUp className={className} aria-hidden="true" />;
    case 'RAY':
    case 'ARROW_LINE':
      return <ArrowUpRight className={className} aria-hidden="true" />;
    case 'EXTENDED_LINE':
      return <Minus className={cn(className, '-rotate-45')} aria-hidden="true" />;
    case 'HORIZONTAL_LINE':
    case 'HORIZONTAL_RAY':
      return <MoveHorizontal className={className} aria-hidden="true" />;
    case 'VERTICAL_LINE':
      return <MoveVertical className={className} aria-hidden="true" />;
    case 'PARALLEL_CHANNEL':
    case 'FIB_RETRACEMENT':
    case 'FIB_EXTENSION':
      return <SlidersHorizontal className={className} aria-hidden="true" />;
    case 'RECTANGLE':
      return <Square className={className} aria-hidden="true" />;
    case 'ELLIPSE':
      return <Circle className={className} aria-hidden="true" />;
    case 'POLYLINE':
      return <Activity className={className} aria-hidden="true" />;
    case 'BRUSH':
      return <Paintbrush className={className} aria-hidden="true" />;
    case 'LONG_POSITION':
      return <TrendingUp className={cn(className, 'text-[#16a34a]')} aria-hidden="true" />;
    case 'SHORT_POSITION':
      return <TrendingDown className={cn(className, 'text-[#dc2626]')} aria-hidden="true" />;
    case 'PRICE_RANGE':
      return <Ruler className={className} aria-hidden="true" />;
    case 'TEXT':
      return <Type className={className} aria-hidden="true" />;
    default:
      return <TrendingUp className={className} aria-hidden="true" />;
  }
}

export interface ChartDrawingToolbarProps {
  activeTool: DrawingToolId;
  onSelectTool: (tool: DrawingToolId) => void;
  magnetEnabled: boolean;
  onToggleMagnet: () => void;
  keepTool: boolean;
  onToggleKeepTool: () => void;
  drawingsHidden: boolean;
  onToggleHidden: () => void;
  drawingsLocked: boolean;
  onToggleLocked: () => void;
  canUndo: boolean;
  onUndo: () => void;
  drawingsCount: number;
  onClearAll: () => void;
}

export function ChartDrawingToolbar({
  activeTool,
  onSelectTool,
  magnetEnabled,
  onToggleMagnet,
  keepTool,
  onToggleKeepTool,
  drawingsHidden,
  onToggleHidden,
  drawingsLocked,
  onToggleLocked,
  canUndo,
  onUndo,
  drawingsCount,
  onClearAll,
}: ChartDrawingToolbarProps) {
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [lastByCategory, setLastByCategory] = useState<Record<string, ActiveDrawingTool>>({
    LINES: 'TREND_LINE',
    FIB: 'FIB_RETRACEMENT',
    SHAPES: 'RECTANGLE',
    TRADING: 'LONG_POSITION',
  });
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handleOutside = (evt: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(evt.target as Node)) {
        setOpenMenu(null);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  const pickTool = (category: string | null, tool: DrawingToolId) => {
    if (category && tool !== 'SELECT') {
      setLastByCategory((prev) => ({ ...prev, [category]: tool }));
    }
    onSelectTool(tool);
    setOpenMenu(null);
  };

  return (
    <div
      ref={rootRef}
      data-testid="chart-drawing-toolbar"
      aria-label="Grafik çizim araçları"
      className="relative z-20 flex w-9 shrink-0 flex-col items-center justify-between border-r border-[#e5e5e5] bg-[#fafafa] py-1.5 select-none"
    >
      <div className="flex w-full flex-col items-center gap-0.5 px-1">
        {/* İmleç / Seçim */}
        <button
          type="button"
          title="İmleç / Seç ve Kaydır (Esc)"
          aria-label="İmleç / Seç"
          aria-pressed={activeTool === 'SELECT'}
          onClick={() => pickTool(null, 'SELECT')}
          className={cn(
            'flex h-7 w-7 items-center justify-center border transition-colors',
            activeTool === 'SELECT'
              ? 'border-[#0a0a0a] bg-[#0a0a0a] text-white'
              : 'border-transparent text-[#525252] hover:border-[#d4d4d4] hover:bg-white hover:text-[#0a0a0a]',
          )}
        >
          <DrawingToolIcon tool="SELECT" className="h-3.5 w-3.5" />
        </button>

        {/* Gruplanmış Çizim Araçları (Çizgiler, Fibonacci, Şekiller, Pozisyon/Ölçüm) */}
        {TOOL_GROUPS.map((group) => {
          const representative = lastByCategory[group.category] ?? group.tools[0];
          const isGroupActive = group.tools.includes(activeTool as ActiveDrawingTool);
          const displayedTool = isGroupActive ? (activeTool as ActiveDrawingTool) : representative;
          const isOpen = openMenu === group.category;
          const displayedMeta = getToolMeta(displayedTool);

          return (
            <div key={group.category} className="relative flex w-full items-center justify-center">
              <button
                type="button"
                title={`${displayedMeta.label} (${group.title} menüsü için sağ ok veya tıklayın)`}
                aria-label={displayedMeta.label}
                aria-pressed={isGroupActive}
                onClick={() => {
                  if (isGroupActive || openMenu === group.category) {
                    setOpenMenu((prev) => (prev === group.category ? null : group.category));
                  } else {
                    pickTool(group.category, displayedTool);
                  }
                }}
                className={cn(
                  'relative flex h-7 w-7 items-center justify-center border transition-colors',
                  isGroupActive
                    ? 'border-[#0a0a0a] bg-[#0a0a0a] text-white'
                    : 'border-transparent text-[#525252] hover:border-[#d4d4d4] hover:bg-white hover:text-[#0a0a0a]',
                )}
              >
                <DrawingToolIcon tool={displayedTool} className="h-3.5 w-3.5" />
                <span
                  role="button"
                  tabIndex={-1}
                  aria-label={`${group.title} listesini aç`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpenMenu((prev) => (prev === group.category ? null : group.category));
                  }}
                  className="absolute bottom-0 right-0 flex h-2.5 w-2.5 items-center justify-center opacity-75 hover:opacity-100"
                >
                  <ChevronRight className="h-2 w-2" aria-hidden="true" />
                </span>
              </button>

              {isOpen && (
                <div
                  role="menu"
                  aria-label={group.title}
                  className="absolute left-9 top-0 z-40 w-56 border border-[#d4d4d4] bg-white p-1 shadow-lg"
                >
                  <div className="border-b border-[#f0f0f0] px-2 py-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-[#737373]">
                    {group.title}
                  </div>
                  <div className="mt-1 space-y-0.5">
                    {group.tools.map((toolId) => {
                      const meta = DRAWING_TOOL_METAS.find((m) => m.id === toolId)!;
                      const selected = activeTool === toolId;
                      return (
                        <button
                          key={toolId}
                          type="button"
                          role="menuitem"
                          onClick={() => pickTool(group.category, toolId)}
                          className={cn(
                            'flex w-full items-center justify-between gap-2 px-2 py-1.5 text-left text-xs transition-all duration-150',
                            selected
                              ? 'bg-[#0a0a0a] text-white shadow-[inset_3px_0_0_#e3c396] hover:bg-[#262626] dark:shadow-[inset_3px_0_0_#5eead4]'
                              : 'text-[#0a0a0a] hover:bg-[#f3efe8] hover:shadow-[inset_3px_0_0_#a67c52] dark:hover:bg-[#1f2730] dark:hover:text-white dark:hover:shadow-[inset_3px_0_0_#14b8a6]',
                          )}
                        >
                          <span className="flex items-center gap-2">
                            <DrawingToolIcon
                              tool={toolId}
                              className={cn('h-3.5 w-3.5 shrink-0', selected && 'text-white')}
                            />
                            <span className="font-medium">{meta.label}</span>
                          </span>
                          {meta.shortcut && (
                            <span
                              className={cn(
                                'font-mono text-[10px]',
                                selected ? 'text-white/70' : 'text-[#737373]',
                              )}
                            >
                              {meta.shortcut}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          );
        })}

        {/* Metin Notu */}
        <button
          type="button"
          title="Metin Notu Ekle"
          aria-label="Metin Notu"
          aria-pressed={activeTool === 'TEXT'}
          onClick={() => pickTool(null, 'TEXT')}
          className={cn(
            'flex h-7 w-7 items-center justify-center border transition-colors',
            activeTool === 'TEXT'
              ? 'border-[#0a0a0a] bg-[#0a0a0a] text-white'
              : 'border-transparent text-[#525252] hover:border-[#d4d4d4] hover:bg-white hover:text-[#0a0a0a]',
          )}
        >
          <DrawingToolIcon tool="TEXT" className="h-3.5 w-3.5" />
        </button>

        <div className="my-1 h-px w-5 bg-[#e5e5e5]" aria-hidden="true" />

        {/* Mıknatıs (Mum OHLC Yapışma) */}
        <button
          type="button"
          title={magnetEnabled ? 'Mıknatıs Açık (Mum OHLC uçlarına yapışır)' : 'Mıknatıs Kapalı'}
          aria-label="Mıknatıs Modu"
          aria-pressed={magnetEnabled}
          onClick={onToggleMagnet}
          className={cn(
            'flex h-7 w-7 items-center justify-center border transition-colors',
            magnetEnabled
              ? 'border-[#2563eb] bg-blue-50 text-[#2563eb]'
              : 'border-transparent text-[#525252] hover:border-[#d4d4d4] hover:bg-white hover:text-[#0a0a0a]',
          )}
        >
          <Magnet className="h-3.5 w-3.5" aria-hidden="true" />
        </button>

        {/* Sürekli Çizim Modu */}
        <button
          type="button"
          title={keepTool ? 'Sürekli Çizim Açık (Çizim bitince araç aktif kalır)' : 'Tek Çizim (Bitince imlece döner)'}
          aria-label="Sürekli Çizim Modu"
          aria-pressed={keepTool}
          onClick={onToggleKeepTool}
          className={cn(
            'flex h-7 w-7 items-center justify-center border transition-colors',
            keepTool
              ? 'border-[#16a34a] bg-emerald-50 text-[#16a34a]'
              : 'border-transparent text-[#525252] hover:border-[#d4d4d4] hover:bg-white hover:text-[#0a0a0a]',
          )}
        >
          <Pin className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      {/* Alt Kontrol Grubu: Gizle, Kilitle, Geri Al, Temizle */}
      <div className="flex w-full flex-col items-center gap-0.5 border-t border-[#e5e5e5] px-1 pt-1">
        <button
          type="button"
          title={drawingsHidden ? 'Çizimleri Göster' : 'Tüm Çizimleri Gizle'}
          aria-label={drawingsHidden ? 'Çizimleri Göster' : 'Tüm Çizimleri Gizle'}
          aria-pressed={drawingsHidden}
          onClick={onToggleHidden}
          className={cn(
            'flex h-7 w-7 items-center justify-center border transition-colors',
            drawingsHidden
              ? 'border-[#d97706] bg-amber-50 text-[#d97706]'
              : 'border-transparent text-[#525252] hover:border-[#d4d4d4] hover:bg-white hover:text-[#0a0a0a]',
          )}
        >
          {drawingsHidden ? (
            <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          title={drawingsLocked ? 'Çizim Kilidini Aç' : 'Tüm Çizimleri Kilitle'}
          aria-label="Çizimleri Kilitle"
          aria-pressed={drawingsLocked}
          onClick={onToggleLocked}
          className={cn(
            'flex h-7 w-7 items-center justify-center border transition-colors',
            drawingsLocked
              ? 'border-[#0a0a0a] bg-[#0a0a0a] text-white'
              : 'border-transparent text-[#525252] hover:border-[#d4d4d4] hover:bg-white hover:text-[#0a0a0a]',
          )}
        >
          {drawingsLocked ? (
            <Lock className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <Unlock className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          title="Son Çizim İşlemini Geri Al (Ctrl+Z)"
          aria-label="Geri Al"
          disabled={!canUndo}
          onClick={onUndo}
          className="flex h-7 w-7 items-center justify-center border border-transparent text-[#525252] transition-colors hover:border-[#d4d4d4] hover:bg-white hover:text-[#0a0a0a] disabled:cursor-not-allowed disabled:opacity-35"
        >
          <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
        </button>

        <button
          type="button"
          title={drawingsCount > 0 ? `Tüm Çizimleri Temizle (${drawingsCount})` : 'Temizlenecek çizim yok'}
          aria-label="Tüm Çizimleri Temizle"
          disabled={drawingsCount === 0}
          onClick={onClearAll}
          className="flex h-7 w-7 items-center justify-center border border-transparent text-[#dc2626] transition-colors hover:border-[#fecaca] hover:bg-red-50 disabled:cursor-not-allowed disabled:text-[#a3a3a3] disabled:opacity-35"
        >
          <Eraser className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

export interface ChartQuickStyleBarProps {
  activeTool: DrawingToolId;
  selectedDrawing: ChartDrawing | null;
  style: DrawingStyle;
  onChangeStyle: (patch: Partial<DrawingStyle>) => void;
  onToggleSelectLock: () => void;
  onDeleteSelected: () => void;
  draftPointCount: number;
  onFinishPolyline?: () => void;
  onCancelDraft: () => void;
}

export function ChartQuickStyleBar({
  activeTool,
  selectedDrawing,
  style,
  onChangeStyle,
  onToggleSelectLock,
  onDeleteSelected,
  draftPointCount,
  onFinishPolyline,
  onCancelDraft,
}: ChartQuickStyleBarProps) {
  if (activeTool === 'SELECT' && !selectedDrawing) {
    return null;
  }

  const effectiveStyle = selectedDrawing ? selectedDrawing.style : style;
  const activeMeta = selectedDrawing ? getToolMeta(selectedDrawing.tool) : getToolMeta(activeTool);

  return (
    <div
      data-testid="chart-quick-style-bar"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-[#e5e5e5] bg-[#fafafa] px-3 py-1.5 text-[11px]"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 font-mono font-semibold text-[#0a0a0a]">
          <DrawingToolIcon tool={activeMeta.id} className="h-3.5 w-3.5" />
          {activeMeta.label}
        </span>
        <span className="hidden text-[#737373] sm:inline">
          {selectedDrawing ? '· Seçili çizim (Delete: Sil)' : `· ${activeMeta.shortHint}`}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {/* Renk Seçimi + Özel & Rastgele Renk */}
        <div className="flex items-center gap-1" aria-label="Çizim rengi">
          {DRAWING_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={`Renk ${c}`}
              onClick={() => onChangeStyle({ color: c })}
              className={cn(
                'h-4 w-4 border transition-transform',
                effectiveStyle.color.toLowerCase() === c.toLowerCase()
                  ? 'scale-110 border-[#0a0a0a] ring-1 ring-[#0a0a0a]'
                  : 'border-[#d4d4d4]',
              )}
              style={{ backgroundColor: c }}
            />
          ))}

          <label
            title={`Özel renk seç (${effectiveStyle.color})`}
            className={cn(
              'relative inline-flex h-5 cursor-pointer items-center gap-1 border px-1.5 font-mono text-[10px] transition-colors',
              !DRAWING_COLORS.some((c) => c.toLowerCase() === effectiveStyle.color.toLowerCase())
                ? 'border-[#0a0a0a] bg-white font-semibold text-[#0a0a0a]'
                : 'border-[#e5e5e5] bg-white text-[#525252] hover:border-[#0a0a0a]',
            )}
          >
            <Palette className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span
              className="h-2.5 w-2.5 shrink-0 border border-black/20"
              style={{ backgroundColor: effectiveStyle.color }}
              aria-hidden="true"
            />
            <input
              type="color"
              data-testid="drawing-custom-color-input"
              aria-label="Özel renk seç"
              value={/^#[0-9a-f]{6}$/i.test(effectiveStyle.color) ? effectiveStyle.color : '#2563eb'}
              onChange={(e) => onChangeStyle({ color: e.target.value })}
              className="sr-only"
            />
          </label>

          <button
            type="button"
            data-testid="drawing-random-color-btn"
            title="Rastgele renk uygula"
            aria-label="Rastgele renk seç"
            onClick={() => onChangeStyle({ color: generateRandomDrawingColor(effectiveStyle.color) })}
            className="inline-flex h-5 items-center gap-1 border border-[#e5e5e5] bg-white px-1.5 font-mono text-[10px] text-[#525252] transition-colors hover:border-[#0a0a0a] hover:text-[#0a0a0a]"
          >
            <Shuffle className="h-3 w-3" aria-hidden="true" />
            <span className="hidden sm:inline">Rastgele</span>
          </button>
        </div>

        <span className="h-3.5 w-px bg-[#d4d4d4]" aria-hidden="true" />

        {/* Kalınlık */}
        <div className="flex items-center gap-0.5">
          {([1, 2, 3] as const).map((w) => (
            <button
              key={w}
              type="button"
              onClick={() => onChangeStyle({ lineWidth: w })}
              className={cn(
                'border px-1.5 py-0.5 font-mono text-[10px]',
                Math.round(effectiveStyle.lineWidth) === w
                  ? 'border-[#0a0a0a] bg-[#0a0a0a] text-white'
                  : 'border-[#e5e5e5] bg-white text-[#525252] hover:border-[#0a0a0a]',
              )}
            >
              {w}px
            </button>
          ))}
        </div>

        {/* Çizgi Tipi */}
        <div className="flex items-center gap-0.5">
          {(
            [
              { id: 'SOLID', label: 'Düz' },
              { id: 'DASHED', label: 'Kesik' },
              { id: 'DOTTED', label: 'Nokta' },
            ] as const satisfies readonly { id: LineDashStyle; label: string }[]
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => onChangeStyle({ lineStyle: item.id })}
              className={cn(
                'border px-1.5 py-0.5 font-mono text-[10px]',
                effectiveStyle.lineStyle === item.id
                  ? 'border-[#0a0a0a] bg-[#0a0a0a] text-white'
                  : 'border-[#e5e5e5] bg-white text-[#525252] hover:border-[#0a0a0a]',
              )}
            >
              {item.label}
            </button>
          ))}
        </div>

        {activeTool === 'POLYLINE' && draftPointCount >= 2 && onFinishPolyline && (
          <button
            type="button"
            onClick={onFinishPolyline}
            className="inline-flex items-center gap-1 border border-[#16a34a] bg-[#16a34a] px-2 py-0.5 font-mono text-[10px] font-semibold text-white hover:bg-[#15803d]"
          >
            <Check className="h-3 w-3" aria-hidden="true" />
            Tamamla ({draftPointCount})
          </button>
        )}

        {activeTool !== 'SELECT' && draftPointCount > 0 && (
          <button
            type="button"
            onClick={onCancelDraft}
            className="border border-[#e5e5e5] bg-white px-2 py-0.5 font-mono text-[10px] text-[#525252] hover:border-[#0a0a0a]"
          >
            İptal
          </button>
        )}

        {selectedDrawing && (
          <>
            <span className="h-3.5 w-px bg-[#d4d4d4]" aria-hidden="true" />
            <button
              type="button"
              onClick={onToggleSelectLock}
              className={cn(
                'inline-flex items-center gap-1 border px-1.5 py-0.5 font-mono text-[10px]',
                selectedDrawing.locked
                  ? 'border-[#0a0a0a] bg-[#0a0a0a] text-white'
                  : 'border-[#e5e5e5] bg-white text-[#525252] hover:border-[#0a0a0a]',
              )}
            >
              {selectedDrawing.locked ? (
                <Lock className="h-3 w-3" aria-hidden="true" />
              ) : (
                <Unlock className="h-3 w-3" aria-hidden="true" />
              )}
              {selectedDrawing.locked ? 'Kilitli' : 'Kilitle'}
            </button>
            <button
              type="button"
              onClick={onDeleteSelected}
              className="inline-flex items-center gap-1 border border-[#fecaca] bg-red-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#dc2626] hover:bg-[#dc2626] hover:text-white"
            >
              <Trash2 className="h-3 w-3" aria-hidden="true" />
              Sil
            </button>
          </>
        )}
      </div>
    </div>
  );
}
