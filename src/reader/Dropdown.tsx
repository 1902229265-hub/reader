import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';

export interface DropdownOption<T extends string = string> {
  key: T;
  label: string;
}

interface DropdownProps<T extends string> {
  id?: string;
  value: T;
  options: ReadonlyArray<DropdownOption<T>>;
  onChange: (value: T) => void;
  ariaLabel?: string;
  className?: string;
  menuClassName?: string;
  align?: 'left' | 'right';
}

export default function Dropdown<T extends string>({
  id,
  value,
  options,
  onChange,
  ariaLabel,
  className,
  menuClassName,
  align = 'left',
}: DropdownProps<T>) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [menuStyle, setMenuStyle] = useState<CSSProperties | null>(null);
  const [portalTarget, setPortalTarget] = useState<Element | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();

  const selectedIndex = Math.max(
    0,
    options.findIndex((o) => o.key === value),
  );
  const selectedOption = options[selectedIndex] ?? options[0];

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 8;
    const gap = 4;

    const spaceBelow = vh - rect.bottom - margin - gap;
    const spaceAbove = rect.top - margin - gap;
    const estimatedHeight = Math.min(240, options.length * 36 + 10);
    const openUpward = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;

    const width = Math.min(Math.max(rect.width, 132), vw - margin * 2);
    const desiredLeft = align === 'right' ? rect.right - width : rect.left;
    const left = Math.max(margin, Math.min(desiredLeft, vw - width - margin));

    if (openUpward) {
      setMenuStyle({
        position: 'fixed',
        left: `${left}px`,
        bottom: `${vh - rect.top + gap}px`,
        width: `${width}px`,
        maxHeight: `${Math.max(120, Math.min(240, spaceAbove))}px`,
      });
    } else {
      setMenuStyle({
        position: 'fixed',
        left: `${left}px`,
        top: `${rect.bottom + gap}px`,
        width: `${width}px`,
        maxHeight: `${Math.max(120, Math.min(240, spaceBelow))}px`,
      });
    }
  }, [options.length, align]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  // 打开时将当前高亮项滚动到可视区域
  useEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    if (!menu) return;
    const activeEl = menu.querySelector<HTMLElement>(`[data-opt-index="${activeIndex}"]`);
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIndex]);

  // 监听点击外部、Esc 关闭、窗口尺寸变化与滚动重算定位
  useEffect(() => {
    if (!open) return;

    function onPointerDown(e: MouseEvent) {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setOpen(false);
    }

    function onWindowKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    }

    function onReposition() {
      updatePosition();
    }

    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onWindowKeyDown, true);
    window.addEventListener('resize', onReposition);
    window.addEventListener('scroll', onReposition, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onWindowKeyDown, true);
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('scroll', onReposition, true);
    };
  }, [open, updatePosition]);

  function openMenu(initialIdx: number) {
    setPortalTarget(
      triggerRef.current?.closest('.reader-root, .bookshelf-page') ?? document.body,
    );
    setActiveIndex(initialIdx);
    setOpen(true);
  }

  function selectOption(opt: DropdownOption<T>) {
    onChange(opt.key);
    setOpen(false);
    triggerRef.current?.focus();
  }

  function handleTriggerKeyDown(e: ReactKeyboardEvent<HTMLButtonElement>) {
    if (options.length === 0) return;

    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openMenu(selectedIndex);
      }
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((idx) => (idx + 1) % options.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((idx) => (idx - 1 + options.length) % options.length);
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveIndex(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveIndex(options.length - 1);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const target = options[activeIndex];
      if (target) selectOption(target);
    } else if (e.key === 'Tab') {
      setOpen(false);
    }
  }

  return (
    <div className={`reader-dropdown${className ? ` ${className}` : ''}`}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        className={`reader-dropdown-trigger${open ? ' open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        onClick={() => {
          if (open) setOpen(false);
          else openMenu(selectedIndex);
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className="reader-dropdown-label">{selectedOption?.label ?? ''}</span>
        <svg
          className="reader-dropdown-arrow"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>

      {open &&
        portalTarget &&
        menuStyle &&
        createPortal(
          <div
            ref={menuRef}
            id={listboxId}
            role="listbox"
            className={`reader-dropdown-menu${menuClassName ? ` ${menuClassName}` : ''}`}
            style={menuStyle}
            aria-label={ariaLabel}
          >
            {options.map((opt, idx) => {
              const isSelected = opt.key === value;
              const isActive = idx === activeIndex;
              return (
                <div
                  key={opt.key}
                  role="option"
                  aria-selected={isSelected}
                  data-opt-index={idx}
                  className={`reader-dropdown-option${isSelected ? ' selected' : ''}${
                    isActive ? ' highlighted' : ''
                  }`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseDown={(e) => {
                    // 阻止触发按钮失焦导致点击穿透
                    e.preventDefault();
                  }}
                  onClick={() => selectOption(opt)}
                >
                  <span className="reader-dropdown-opt-label">{opt.label}</span>
                  {isSelected && (
                    <svg
                      className="reader-dropdown-check"
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M20 6L9 17l-5-5" />
                    </svg>
                  )}
                </div>
              );
            })}
          </div>,
          portalTarget,
        )}
    </div>
  );
}
