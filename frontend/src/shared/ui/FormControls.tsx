import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Check, ChevronDown } from 'lucide-react';
import { cn } from './cn';

export interface FieldGroupProps {
  label: string;
  htmlFor?: string;
  hint?: string;
  error?: string | null;
  required?: boolean;
  rightAddon?: React.ReactNode;
  children: (id: string) => React.ReactNode;
  className?: string;
}

export function FieldGroup({
  label,
  htmlFor,
  hint,
  error,
  required,
  rightAddon,
  children,
  className,
}: FieldGroupProps) {
  const generatedId = useId();
  const fieldId = htmlFor ?? generatedId;

  return (
    <div className={cn('min-w-0 space-y-1.5', className)}>
      <div className="flex items-center justify-between gap-2">
        <label
          htmlFor={fieldId}
          className="min-w-0 truncate text-[11px] font-semibold tracking-normal text-[#404040]"
          title={label}
        >
          {label}
          {required && <span className="ml-1 text-[#dc2626]">*</span>}
        </label>
        {rightAddon && <div className="shrink-0 text-[11px] font-mono text-[#737373]">{rightAddon}</div>}
      </div>
      {children(fieldId)}
      {error ? (
        <p role="alert" className="flex items-center gap-1.5 text-xs text-[#dc2626]">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </p>
      ) : hint ? (
        <p className="text-[11px] text-[#737373]">{hint}</p>
      ) : null}
    </div>
  );
}

export interface TextInputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  hasError?: boolean;
  suffix?: string;
}

export const TextInput = React.forwardRef<HTMLInputElement, TextInputProps>(function TextInput(
  { hasError, suffix, className, ...rest },
  ref
) {
  return (
    <div className="relative flex items-center">
      <input
        ref={ref}
        className={cn(
          'h-9 w-full rounded-none border bg-[#f5f5f5] px-3 text-sm text-[#0a0a0a] placeholder:text-[#737373] transition-colors',
          hasError
            ? 'border-[#dc2626] focus:border-[#dc2626]'
            : 'border-[#e5e5e5] hover:border-[#a3a3a3] focus:border-[#0a0a0a] focus:bg-white',
          suffix && 'pr-14',
          className
        )}
        aria-invalid={hasError || undefined}
        {...rest}
      />
      {suffix && (
        <span className="pointer-events-none absolute right-3 text-xs font-mono text-[#737373]">
          {suffix}
        </span>
      )}
    </div>
  );
});

export interface DecimalInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type' | 'onChange' | 'value'> {
  value: string;
  onChange: (rawValue: string) => void;
  suffix?: string;
  hasError?: boolean;
}

/**
 * Finansal değer girişi ham string olarak korunur; tarayıcının type="number" ok tuşu
 * veya kayan nokta yuvarlama hatalarına maruz bırakılmaz.
 */
export function DecimalInput({
  value,
  onChange,
  suffix,
  hasError,
  className,
  ...rest
}: DecimalInputProps) {
  return (
    <TextInput
      type="text"
      inputMode="decimal"
      autoComplete="off"
      spellCheck={false}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      suffix={suffix}
      hasError={hasError}
      className={cn('font-mono tabular-nums', className)}
      {...rest}
    />
  );
}

export interface SelectInputProps extends React.SelectHTMLAttributes<HTMLSelectElement> {
  hasError?: boolean;
  menuAlign?: 'left' | 'right';
}

interface ParsedSelectOption {
  value: string;
  label: string;
  disabled: boolean;
  title?: string;
}

function extractOptionText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractOptionText).join('');
  if (React.isValidElement(node)) {
    const props = node.props as { children?: React.ReactNode };
    return extractOptionText(props.children);
  }
  return '';
}

function parseSelectOptions(children: React.ReactNode): ParsedSelectOption[] {
  const options: ParsedSelectOption[] = [];
  React.Children.forEach(children, (child) => {
    if (!React.isValidElement(child)) return;
    if (child.type === React.Fragment) {
      const props = child.props as { children?: React.ReactNode };
      options.push(...parseSelectOptions(props.children));
      return;
    }
    if (child.type === 'option') {
      const props = child.props as React.OptionHTMLAttributes<HTMLOptionElement>;
      const label = extractOptionText(props.children).replace(/\s+/g, ' ').trim();
      const rawValue = props.value !== undefined ? String(props.value) : label;
      options.push({
        value: rawValue,
        label: label || rawValue,
        disabled: Boolean(props.disabled),
        title: props.title,
      });
      return;
    }
    if (child.type === 'optgroup') {
      const props = child.props as React.OptgroupHTMLAttributes<HTMLOptGroupElement>;
      options.push(...parseSelectOptions(props.children));
    }
  });
  return options;
}

export const SelectInput = React.forwardRef<HTMLSelectElement, SelectInputProps>(function SelectInput(
  {
    hasError,
    menuAlign = 'left',
    className,
    children,
    id,
    value,
    defaultValue,
    disabled,
    onChange,
    onFocus,
    'aria-label': ariaLabel,
    'aria-labelledby': ariaLabelledBy,
    ...rest
  },
  forwardedRef
) {
  const options = useMemo(() => parseSelectOptions(children), [children]);
  const [uncontrolledValue, setUncontrolledValue] = useState<string>(() => {
    if (defaultValue !== undefined) return String(defaultValue);
    return options.find((opt) => !opt.disabled)?.value ?? options[0]?.value ?? '';
  });

  const currentValue = value !== undefined ? String(value) : uncontrolledValue;
  const selectedOption =
    options.find((opt) => opt.value === currentValue) ?? options[0] ?? null;

  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [menuPos, setMenuPos] = useState<{
    top: number;
    left: number;
    width: number;
    openUpward: boolean;
  } | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const selectRef = useRef<HTMLSelectElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const setMergedSelectRef = useCallback(
    (node: HTMLSelectElement | null) => {
      selectRef.current = node;
      if (typeof forwardedRef === 'function') {
        forwardedRef(node);
      } else if (forwardedRef) {
        forwardedRef.current = node;
      }
    },
    [forwardedRef]
  );

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const estimatedHeight = Math.min(options.length * 36 + 10, 260);
    const spaceBelow = window.innerHeight - rect.bottom - 8;
    const spaceAbove = rect.top - 8;
    const openUpward = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
    const width = Math.max(rect.width, 180);
    const rawLeft = menuAlign === 'right' ? rect.right - width : rect.left;
    const clampedLeft = Math.max(8, Math.min(rawLeft, window.innerWidth - width - 8));

    setMenuPos({
      top: openUpward ? rect.top - 4 : rect.bottom + 4,
      left: clampedLeft,
      width: rect.width,
      openUpward,
    });
  }, [menuAlign, options.length]);

  useEffect(() => {
    if (!open) {
      setActiveIndex(-1);
      return;
    }
    updatePosition();
    const handlePointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node;
      if (
        containerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const handleScrollOrResize = (ev: Event) => {
      if (menuRef.current && ev.target instanceof Node && menuRef.current.contains(ev.target)) {
        return;
      }
      updatePosition();
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      } else if (ev.key === 'Tab') {
        setOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('scroll', handleScrollOrResize, true);
    window.addEventListener('resize', handleScrollOrResize);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('scroll', handleScrollOrResize, true);
      window.removeEventListener('resize', handleScrollOrResize);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, updatePosition]);

  const handleNativeChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    if (value === undefined) {
      setUncontrolledValue(e.target.value);
    }
    onChange?.(e);
  };

  const commitSelection = (nextValue: string) => {
    setOpen(false);
    if (nextValue === currentValue) {
      triggerRef.current?.focus();
      return;
    }
    if (value === undefined) {
      setUncontrolledValue(nextValue);
    }
    const selectEl = selectRef.current;
    if (selectEl) {
      const descriptor = Object.getOwnPropertyDescriptor(
        window.HTMLSelectElement.prototype,
        'value'
      );
      descriptor?.set?.call(selectEl, nextValue);
      selectEl.dispatchEvent(new Event('change', { bubbles: true }));
    }
    triggerRef.current?.focus();
  };

  const moveHighlight = (delta: 1 | -1) => {
    if (options.length === 0) return;
    const enabledIndices = options
      .map((opt, idx) => (!opt.disabled ? idx : -1))
      .filter((idx) => idx >= 0);
    if (enabledIndices.length === 0) return;

    const currentPos = enabledIndices.indexOf(activeIndex);
    if (currentPos === -1) {
      const selectedIdx = options.findIndex((opt) => opt.value === currentValue && !opt.disabled);
      setActiveIndex(selectedIdx >= 0 ? selectedIdx : enabledIndices[0]);
      return;
    }
    const nextPos = (currentPos + delta + enabledIndices.length) % enabledIndices.length;
    setActiveIndex(enabledIndices[nextPos]);
  };

  const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled || options.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        const idx = options.findIndex((opt) => opt.value === currentValue && !opt.disabled);
        setActiveIndex(idx >= 0 ? idx : 0);
      } else {
        moveHighlight(1);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        const idx = options.findIndex((opt) => opt.value === currentValue && !opt.disabled);
        setActiveIndex(idx >= 0 ? idx : Math.max(0, options.length - 1));
      } else {
        moveHighlight(-1);
      }
    } else if (e.key === 'Enter' || e.key === ' ') {
      if (open && activeIndex >= 0 && options[activeIndex] && !options[activeIndex].disabled) {
        e.preventDefault();
        commitSelection(options[activeIndex].value);
      } else if (e.key === ' ') {
        e.preventDefault();
        setOpen((prev) => !prev);
      }
    }
  };

  const isAutoWidth = Boolean(className?.includes('w-auto'));

  const dropdownPortal =
    open && menuPos && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={menuRef}
            role="menu"
            data-select-menu
            aria-label={ariaLabel || 'Seçenek listesi'}
            style={{
              position: 'fixed',
              top: menuPos.top,
              left: menuPos.left,
              minWidth: menuPos.width,
              maxWidth: 'min(92vw, 440px)',
              transform: menuPos.openUpward ? 'translateY(-100%)' : undefined,
              zIndex: 90,
            }}
            className="max-h-64 overflow-y-auto rounded-none border p-1"
            onMouseLeave={() => setActiveIndex(-1)}
          >
            {options.map((opt, idx) => {
              const isSelected = opt.value === currentValue;
              const isHighlighted = activeIndex === idx;
              return (
                <button
                  key={`${opt.value}-${idx}`}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isSelected}
                  disabled={opt.disabled}
                  title={opt.title || opt.label}
                  data-select-option
                  data-selected={isSelected ? 'true' : 'false'}
                  data-highlighted={isHighlighted ? 'true' : 'false'}
                  onMouseEnter={() => {
                    if (!opt.disabled) setActiveIndex(idx);
                  }}
                  onClick={() => {
                    if (!opt.disabled) commitSelection(opt.value);
                  }}
                  className={cn(
                    'flex w-full items-center justify-between gap-2.5 px-2.5 py-2 text-left text-xs transition-all duration-150',
                    opt.disabled ? 'cursor-not-allowed opacity-45' : 'cursor-pointer'
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{opt.label}</span>
                  {isSelected && (
                    <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  )}
                </button>
              );
            })}
          </div>,
          document.body
        )
      : null;

  return (
    <div ref={containerRef} className={cn('relative', isAutoWidth ? 'w-auto' : 'w-full')}>
      {/* Erişilebilirlik, form etiketleri (htmlFor) ve native form/test uyumluluğu için gizli select */}
      <select
        ref={setMergedSelectRef}
        id={id}
        value={value}
        defaultValue={defaultValue}
        disabled={disabled}
        onChange={handleNativeChange}
        tabIndex={-1}
        aria-invalid={hasError || undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        onFocus={(e) => {
          onFocus?.(e);
          if (!disabled && triggerRef.current && e.target === document.activeElement) {
            triggerRef.current.focus();
          }
        }}
        className="sr-only pointer-events-none"
        {...rest}
      >
        {children}
      </select>

      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-invalid={hasError || undefined}
        data-select-trigger
        data-open={open ? 'true' : 'false'}
        data-error={hasError ? 'true' : 'false'}
        onClick={() => {
          if (!disabled && options.length > 0) {
            setOpen((prev) => !prev);
          }
        }}
        onKeyDown={handleTriggerKeyDown}
        className={cn(
          'flex h-9 w-full items-center justify-between gap-2 rounded-none border px-3 text-left text-sm transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-50',
          className
        )}
      >
        <span className="min-w-0 flex-1 truncate">{selectedOption?.label ?? ''}</span>
        <ChevronDown
          className={cn(
            'h-3.5 w-3.5 shrink-0 opacity-70 transition-transform duration-150',
            open && 'rotate-180'
          )}
          aria-hidden="true"
        />
      </button>

      {dropdownPortal}
    </div>
  );
});
