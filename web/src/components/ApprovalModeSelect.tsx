import { CaretDown, Check } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { ApprovalMode } from "../api/client";

interface ModeMeta {
  value: ApprovalMode;
  label: string;
  desc: string;
}

const MODES: ModeMeta[] = [
  { value: "ask", label: "挂起等待", desc: "工具调用暂停，等待显式批准" },
  { value: "allow_once", label: "自动批准", desc: "所有工具调用自动放行" },
  { value: "deny", label: "自动拒绝", desc: "所有工具调用自动拒绝" },
];

const HINT =
  "网关默认审批策略：对外部 OpenAI / A2A 调用生效并持久化。控制台自身的「执行」始终展示审批流程。";

/**
 * Compact policy picker for the protocol bar. A native <select> cannot be
 * styled to match the bar (its popup is OS-rendered), so this is a small
 * listbox with roving focus and full keyboard support.
 */
export function ApprovalModeSelect({
  value,
  onChange,
}: {
  value: ApprovalMode;
  onChange: (mode: ApprovalMode) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const current = MODES.find((mode) => mode.value === value) ?? MODES[0]!;

  const openMenu = (focusIndex = MODES.indexOf(current)) => {
    setOpen(true);
    requestAnimationFrame(() => optionRefs.current[focusIndex]?.focus());
  };

  const closeMenu = (refocus = false) => {
    setOpen(false);
    if (refocus) buttonRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  const select = (mode: ApprovalMode) => {
    onChange(mode);
    closeMenu(true);
  };

  const onOptionKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = optionRefs.current.findIndex(
      (element) => element === document.activeElement,
    );
    if (event.key === "ArrowDown") {
      event.preventDefault();
      optionRefs.current[(index + 1) % MODES.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      optionRefs.current[(index - 1 + MODES.length) % MODES.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      optionRefs.current[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      optionRefs.current[MODES.length - 1]?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      closeMenu(true);
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  };

  return (
    <div className="approval" data-mode={value} ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className="approval-btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`默认审批策略：${current.label}`}
        title={HINT}
        onClick={() => (open ? closeMenu() : openMenu())}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            openMenu();
          }
        }}
      >
        <span className="approval-dot" aria-hidden="true" />
        <span className="approval-text">
          <span className="approval-caption">审批</span>
          <span className="approval-value">{current.label}</span>
        </span>
        <CaretDown
          size={12}
          weight="bold"
          className="approval-caret"
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          className="approval-menu"
          role="listbox"
          aria-label="默认审批策略"
          onKeyDown={onOptionKeyDown}
        >
          <div className="approval-menu-head">默认审批策略</div>
          {MODES.map((mode, index) => (
            <button
              key={mode.value}
              ref={(element) => {
                optionRefs.current[index] = element;
              }}
              type="button"
              role="option"
              aria-selected={mode.value === value}
              tabIndex={-1}
              data-mode={mode.value}
              className="approval-option"
              onClick={() => select(mode.value)}
            >
              <span className="approval-dot" aria-hidden="true" />
              <span className="approval-option-text">
                <span className="approval-option-label">{mode.label}</span>
                <span className="approval-option-desc">{mode.desc}</span>
              </span>
              {mode.value === value && (
                <Check
                  size={13}
                  weight="bold"
                  className="approval-check"
                  aria-hidden="true"
                />
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}