import { useCallback, useRef } from "react";

export interface SplitterProps {
  /** "vertical" = a vertical bar that resizes columns; "horizontal" = a horizontal bar. */
  orientation: "vertical" | "horizontal";
  /** Current value (px for columns, 0..1 fraction for rows). */
  value: number;
  min: number;
  max: number;
  /** Called with the new clamped value while dragging / pressing arrows. */
  onChange: (next: number) => void;
  /** Double-click or Enter restores the default. */
  onReset: () => void;
  /** Accessible name, e.g. "调整 Agent 列表宽度". */
  label: string;
  className?: string;
}

const STEP = 16;
const STEP_LARGE = 64;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Resizable pane divider.
 *
 * Pointer dragging is one path only: the separator is focusable and responds to
 * arrow keys, Home/End and Enter, because WCAG 2.2 requires a non-dragging
 * alternative for every drag interaction.
 */
export function Splitter({
  orientation,
  value,
  min,
  max,
  onChange,
  onReset,
  label,
  className = "",
}: SplitterProps) {
  const start = useRef({ pos: 0, value: 0 });
  const vertical = orientation === "vertical";

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      const target = event.currentTarget;
      target.setPointerCapture(event.pointerId);
      start.current = {
        pos: vertical ? event.clientX : event.clientY,
        value,
      };
    },
    [vertical, value],
  );

  const onPointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
      const pos = vertical ? event.clientX : event.clientY;
      const delta = pos - start.current.pos;
      const parent = event.currentTarget.parentElement;
      let next: number;
      if (vertical) {
        next = start.current.value + delta;
      } else {
        const height = parent?.clientHeight ?? 1;
        next = start.current.value + delta / Math.max(height, 1);
      }
      onChange(clamp(next, min, max));
    },
    [vertical, min, max, onChange],
  );

  const onPointerUp = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const target = event.currentTarget;
    if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
  }, []);

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const decrease = vertical ? "ArrowLeft" : "ArrowUp";
      const increase = vertical ? "ArrowRight" : "ArrowDown";
      // Columns move in pixels, rows in fractions of the parent height.
      const step = vertical
        ? event.shiftKey
          ? STEP_LARGE
          : STEP
        : event.shiftKey
          ? 0.08
          : 0.02;

      if (event.key === decrease) {
        event.preventDefault();
        onChange(clamp(value - step, min, max));
      } else if (event.key === increase) {
        event.preventDefault();
        onChange(clamp(value + step, min, max));
      } else if (event.key === "Home") {
        event.preventDefault();
        onChange(min);
      } else if (event.key === "End") {
        event.preventDefault();
        onChange(max);
      } else if (event.key === "Enter") {
        event.preventDefault();
        onReset();
      }
    },
    [vertical, value, min, max, onChange, onReset],
  );

  const ariaNow = vertical ? Math.round(value) : Math.round(value * 100);

  return (
    <div
      className={`split ${vertical ? "split-v" : "split-h"} ${className}`}
      role="separator"
      aria-label={label}
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-valuenow={ariaNow}
      aria-valuemin={vertical ? Math.round(min) : Math.round(min * 100)}
      aria-valuemax={vertical ? Math.round(max) : Math.round(max * 100)}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onKeyDown={onKeyDown}
      onDoubleClick={onReset}
    />
  );
}
