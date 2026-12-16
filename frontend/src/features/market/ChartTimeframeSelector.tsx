import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { cn } from '@/shared/ui/cn';
import {
  ALL_BINANCE_TIMEFRAME_GROUPS,
  CHART_TIMEFRAME_OPTIONS,
  getTimeframeMeta,
  type ChartTimeframe,
} from './chartTheme';

export interface ChartTimeframeSelectorProps {
  value: ChartTimeframe;
  onChange: (next: ChartTimeframe) => void;
  inactiveButtonClassName?: string;
}

/**
 * Kompakt Binance zaman aralığı seçici:
 * Sık kullanılan periyotları tek satırda sunar; tüm Binance Futures periyotlarını
 * (3dk, 30dk, 2s, 6s, 8s, 12s, 3G, 1H, 1Ay dahil) açılır menüde toplar.
 */
export function ChartTimeframeSelector({
  value,
  onChange,
  inactiveButtonClassName = 'border-[#e5e5e5] bg-[#f5f5f5] text-[#737373] hover:border-[#0a0a0a] hover:text-[#0a0a0a]',
}: ChartTimeframeSelectorProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const isPrimarySelected = useMemo(
    () => CHART_TIMEFRAME_OPTIONS.some((opt) => opt.value === value),
    [value],
  );
  const activeMeta = useMemo(() => getTimeframeMeta(value), [value]);

  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (ev: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(ev.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen]);

  return (
    <div
      ref={containerRef}
      className="relative flex flex-wrap items-center gap-1"
      role="group"
      aria-label="Grafik zaman aralığı"
    >
      {CHART_TIMEFRAME_OPTIONS.map((item) => (
        <button
          key={item.value}
          type="button"
          title={item.title}
          onClick={() => {
            onChange(item.value);
            setMenuOpen(false);
          }}
          aria-pressed={value === item.value}
          className={cn(
            'rounded-none border px-2 py-1 font-mono text-xs transition-colors',
            value === item.value
              ? 'border-[#0a0a0a] bg-[#0a0a0a] font-semibold text-white'
              : inactiveButtonClassName,
          )}
        >
          {item.label}
        </button>
      ))}

      <div className="relative">
        <button
          type="button"
          data-testid="timeframe-more-btn"
          aria-expanded={menuOpen}
          aria-haspopup="true"
          title="Tüm Binance zaman aralıkları (3dk, 30dk, 2s, 6s, 8s, 12s, 3G, 1H, 1Ay)"
          onClick={() => setMenuOpen((prev) => !prev)}
          className={cn(
            'inline-flex items-center gap-1 rounded-none border px-2 py-1 font-mono text-xs transition-colors',
            !isPrimarySelected
              ? 'border-[#0a0a0a] bg-[#0a0a0a] font-semibold text-white'
              : inactiveButtonClassName,
          )}
        >
          <span>{!isPrimarySelected ? activeMeta.label : 'Tümü'}</span>
          <ChevronDown
            className={cn('h-3 w-3 transition-transform', menuOpen && 'rotate-180')}
            aria-hidden="true"
          />
        </button>

        {menuOpen && (
          <div
            data-testid="timeframe-more-menu"
            role="menu"
            aria-label="Tüm Binance zaman aralıkları"
            className="absolute right-0 top-full z-40 mt-1.5 w-[290px] sm:w-[320px] rounded-none border border-[#d4d4d4] bg-white p-2.5 shadow-lg space-y-2.5"
          >
            <div className="flex items-center justify-between border-b border-[#e5e5e5] pb-1.5">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-wider text-[#525252]">
                Binance USD-M Zaman Aralıkları
              </span>
              <span className="font-mono text-[10px] text-[#737373]">15 Periyot + 2 Görünüm</span>
            </div>

            {ALL_BINANCE_TIMEFRAME_GROUPS.map((group) => (
              <div key={group.id} className="space-y-1">
                <div className="font-mono text-[10px] font-medium text-[#737373]">
                  {group.heading}
                </div>
                <div className="grid grid-cols-4 gap-1">
                  {group.items.map((opt) => {
                    const selected = value === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        data-testid={`timeframe-opt-${opt.value}`}
                        title={opt.title}
                        onClick={() => {
                          onChange(opt.value);
                          setMenuOpen(false);
                        }}
                        className={cn(
                          'flex flex-col items-center justify-center border px-1.5 py-1 font-mono text-[11px] transition-all duration-150',
                          selected
                            ? 'border-[#0a0a0a] bg-[#0a0a0a] font-semibold text-white hover:bg-[#262626] dark:hover:bg-[#115e59]'
                            : 'border-[#e5e5e5] bg-[#f5f5f5] text-[#404040] hover:border-[#a67c52] hover:bg-[#f3efe8] hover:text-[#0a0a0a] dark:hover:border-[#14b8a6] dark:hover:bg-[#1f2730] dark:hover:text-white',
                        )}
                      >
                        <span>{opt.label}</span>
                        {opt.badge && opt.badge !== opt.label && (
                          <span
                            className={cn(
                              'text-[9px] leading-tight',
                              selected ? 'text-white/75' : 'text-[#737373]',
                            )}
                          >
                            {opt.badge}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
