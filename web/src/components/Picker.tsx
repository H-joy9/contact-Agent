import { CaretDown, Check, MagnifyingGlass } from "@phosphor-icons/react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";

export interface PickerOption {
  value: string;
  /** Primary text inside the menu. */
  label: string;
  /** Secondary line (full id, hint). Rendered in mono, truncated. */
  description?: string;
  /** Section heading; options are grouped even when not adjacent. */
  group?: string;
  disabled?: boolean;
  /** Small trailing status pill (e.g. 可用 / 未验证). */
  badge?: string;
  tone?: "ok" | "warn" | "muted" | "danger";
  /** Text shown on the trigger instead of `label` (e.g. the full model id). */
  triggerLabel?: string;
  /**
   * Override the picker-level `mono` for this option. Chinese labels must stay
   * in the sans stack: the mono stack has no CJK glyphs, so the browser falls
   * back to a monospace CJK face (SimSun on Windows) that looks thin and
   * blurry at small sizes.
   */
  mono?: boolean;
}

interface PickerProps {
  value: string;
  options: PickerOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
  searchPlaceholder?: string;
  emptyLabel?: string;
  disabled?: boolean;
  /** Mono type for the trigger value + option labels (ids, model names). */
  mono?: boolean;
  /** Force the search box; defaults to on at 10+ options. */
  searchable?: boolean;
}

interface Position {
  left: number;
  width: number;
  maxHeight: number;
  top?: number;
  bottom?: number;
}

/**
 * A styled listbox for long option lists.
 *
 * A native <select> popup is OS-rendered, so it cannot be grouped, searched or
 * themed. This renders its own menu in a portal (the form panel scrolls and
 * would clip an absolutely positioned menu), keeps the search box sticky, and
 * supports arrows / Home / End / Enter / Escape / type-to-filter.
 */
export function Picker({
  value,
  options,
  onChange,
  ariaLabel,
  searchPlaceholder = "搜索…",
  emptyLabel = "没有匹配项",
  disabled = false,
  mono = false,
  searchable,
}: PickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState<Position | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef(new Map<string, HTMLButtonElement>());

  const showSearch = searchable ?? options.length >= 10;
  const selected = options.find((option) => option.value === value);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return options;
    return options.filter((option) =>
      [option.label, option.value, option.description, option.badge, option.group]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(needle)),
    );
  }, [options, query]);

  // Group by name while preserving first-seen order, so non-adjacent options
  // of the same group still land together.
  const groups = useMemo(() => {
    const map = new Map<string, PickerOption[]>();
    for (const option of visible) {
      const key = option.group ?? "";
      const bucket = map.get(key);
      if (bucket) bucket.push(option);
      else map.set(key, [option]);
    }
    return [...map.entries()].map(([name, items]) => ({ name, options: items }));
  }, [visible]);

  const measure = (): void => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const margin = 12;
    const width = Math.min(Math.max(rect.width, 320), window.innerWidth - margin * 2);
    const left = Math.min(Math.max(margin, rect.left), window.innerWidth - width - margin);
    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    // Flip up only when the space below is clearly worse, so a short menu does
    // not jump above the trigger for no reason.
    const openUp = spaceBelow < 220 && spaceAbove > spaceBelow;
    const maxHeight = Math.min(360, Math.max(120, (openUp ? spaceAbove : spaceBelow) - 6));
    setPosition({
      left,
      width,
      maxHeight,
      ...(openUp ? { bottom: window.innerHeight - rect.top + 6 } : { top: rect.bottom + 6 }),
    });
  };

  const openMenu = (): void => {
    if (disabled) return;
    setQuery("");
    setOpen(true);
  };

  const closeMenu = (refocus = false): void => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };

  const select = (option: PickerOption): void => {
    if (option.disabled) return;
    onChange(option.value);
    closeMenu(true);
  };

  useLayoutEffect(() => {
    if (!open) return;
    measure();
    // Focus synchronously (layout phase) so the very first keystroke already
    // lands inside the menu — a raf delay lets it hit the trigger instead.
    if (showSearch) {
      searchRef.current?.focus();
      return;
    }
    const target = optionRefs.current.get(value) ?? [...optionRefs.current.values()][0];
    target?.focus();
    // `value` only seeds the initial focus target; re-running on every
    // keystroke would steal focus out of the search box.
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onScroll = (): void => measure();
    window.addEventListener("resize", onScroll);
    // Capture phase: the form panel and the page can both scroll.
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", onScroll);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as Node;
      if (rootRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  const enabledValues = visible.filter((option) => !option.disabled).map((option) => option.value);

  const focusAt = (index: number): void => {
    if (enabledValues.length === 0) return;
    const wrapped = ((index % enabledValues.length) + enabledValues.length) % enabledValues.length;
    optionRefs.current.get(enabledValues[wrapped]!)?.focus();
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const activeIndex = enabledValues.findIndex(
      (optionValue) => optionRefs.current.get(optionValue) === document.activeElement,
    );

    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusAt(activeIndex < 0 ? 0 : activeIndex + 1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      focusAt(activeIndex < 0 ? enabledValues.length - 1 : activeIndex - 1);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      focusAt(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      focusAt(enabledValues.length - 1);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      closeMenu(true);
      return;
    }
    if (event.key === "Tab") {
      setOpen(false);
      return;
    }
    // Enter inside the search box picks the first enabled match.
    if (event.key === "Enter" && document.activeElement === searchRef.current) {
      const first = visible.find((option) => !option.disabled);
      if (first) {
        event.preventDefault();
        select(first);
      }
    }
  };

  const triggerLabel = selected?.triggerLabel ?? selected?.label ?? "未选择";
  const triggerMono = mono && (selected?.mono ?? true);

  return (
    <div className={`picker ${mono ? "picker-mono" : ""}`} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="picker-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${ariaLabel}：${triggerLabel}`}
        disabled={disabled}
        title={triggerLabel}
        onClick={() => (open ? closeMenu() : openMenu())}
        onKeyDown={(event) => {
          if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            openMenu();
          }
        }}
      >
        <span className="picker-value">
          <span className={`picker-value-label${triggerMono ? " mono" : ""}`}>{triggerLabel}</span>
        </span>
        <CaretDown size={12} weight="bold" className="picker-caret" aria-hidden="true" />
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            className="picker-menu"
            style={position ?? undefined}
            onKeyDown={onMenuKeyDown}
          >
            {showSearch && (
              <div className="picker-search">
                <MagnifyingGlass size={14} aria-hidden="true" />
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={searchPlaceholder}
                  aria-label={searchPlaceholder}
                  spellCheck={false}
                  autoComplete="off"
                />
                <span className="picker-count" aria-hidden="true">
                  {visible.length}/{options.length}
                </span>
              </div>
            )}

            <div className="picker-list" role="listbox" aria-label={ariaLabel}>
              {groups.length === 0 && <div className="picker-empty">{emptyLabel}</div>}
              {groups.map((group) => (
                <div
                  key={group.name || "__ungrouped"}
                  className="picker-group"
                  role="group"
                  aria-label={group.name || undefined}
                >
                  {group.name && (
                    <div className="picker-group-head" aria-hidden="true">
                      {group.name}
                    </div>
                  )}
                  {group.options.map((option) => {
                    const isSelected = option.value === value;
                    return (
                      <button
                        key={option.value}
                        ref={(element) => {
                          if (element) optionRefs.current.set(option.value, element);
                          else optionRefs.current.delete(option.value);
                        }}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        disabled={option.disabled}
                        tabIndex={-1}
                        className="picker-option"
                        title={option.triggerLabel ?? option.label}
                        onClick={() => select(option)}
                      >
                        <span className="picker-option-text">
                          <span
                            className={`picker-option-label${
                              (option.mono ?? mono) ? " mono" : ""
                            }`}
                          >
                            {option.label}
                          </span>
                          {option.description && (
                            <span className="picker-option-desc">{option.description}</span>
                          )}
                        </span>
                        {option.badge && (
                          <span className={`picker-badge ${option.tone ?? "muted"}`}>
                            {option.badge}
                          </span>
                        )}
                        {isSelected && (
                          <Check size={13} weight="bold" className="picker-check" aria-hidden="true" />
                        )}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}