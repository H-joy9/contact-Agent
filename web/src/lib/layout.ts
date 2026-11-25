/** Persisted pane sizes for the workbench shell. */

export interface PaneSizes {
  /** Agent list width, px. */
  ctx: number;
  /** Request form width, px. */
  form: number;
  /** Request pane share of the work area height, 0..1. */
  request: number;
  /** Request vs response share inside the request pane, 0..1. */
  body: number;
}

export const LIMITS = {
  ctx: { min: 200, max: 460 },
  form: { min: 260, max: 560 },
  request: { min: 0.22, max: 0.8 },
  body: { min: 0.2, max: 0.8 },
};

const KEY = "agent-gateway:layout:v7";

/** Reference proportions measured from the design mock, applied to any width. */
const RATIO = { ctx: 0.138, form: 0.15, request: 0.74, body: 0.53 };

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function viewportWidth(): number {
  return typeof window === "undefined" ? 1440 : window.innerWidth;
}

/**
 * Defaults are viewport-proportional so the layout keeps the design's balance on
 * wide screens without collapsing on narrow ones (min clamps protect usability).
 */
export function defaultSizes(width = viewportWidth()): PaneSizes {
  return {
    ctx: Math.round(clamp(width * RATIO.ctx, LIMITS.ctx.min, LIMITS.ctx.max)),
    form: Math.round(clamp(width * RATIO.form, LIMITS.form.min, LIMITS.form.max)),
    request: RATIO.request,
    body: RATIO.body,
  };
}

export function loadSizes(): PaneSizes {
  const fallback = defaultSizes();
  if (typeof localStorage === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PaneSizes>;
    return {
      ctx: clamp(Number(parsed.ctx) || fallback.ctx, LIMITS.ctx.min, LIMITS.ctx.max),
      form: clamp(Number(parsed.form) || fallback.form, LIMITS.form.min, LIMITS.form.max),
      request: clamp(Number(parsed.request) || fallback.request, LIMITS.request.min, LIMITS.request.max),
      body: clamp(Number(parsed.body) || fallback.body, LIMITS.body.min, LIMITS.body.max),
    };
  } catch {
    return fallback;
  }
}

export function saveSizes(sizes: PaneSizes): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(sizes));
  } catch {
    /* storage may be unavailable (private mode) */
  }
}
