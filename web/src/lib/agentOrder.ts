/**
 * User-defined agent ordering, persisted to localStorage.
 *
 * A sparse Map<agentId, orderIndex>: agents the user explicitly ordered sort
 * first (ascending), everything else keeps its default sort after them. New
 * agents land in the unordered tail — they never shuffle a hand-tuned order.
 *
 * Order values are assigned in tens (10, 20, …) so a single move can renumber
 * just its neighbours instead of rewriting every entry.
 */

const KEY = "agent-gateway:agent-order:v1";

export type OrderMap = Map<string, number>;

function clampOrder(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

export function loadOrder(): OrderMap {
  const map: OrderMap = new Map();
  if (typeof localStorage === "undefined") return map;
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return map;
    const parsed = JSON.parse(raw) as Record<string, number>;
    for (const [id, value] of Object.entries(parsed)) {
      if (typeof value === "number") map.set(id, clampOrder(value));
    }
  } catch {
    /* unreadable order falls back to defaults */
  }
  return map;
}

export function saveOrder(map: OrderMap): void {
  try {
    // Persist only the ordered subset, sorted, so the file stays small.
    const sorted = [...map.entries()].sort((a, b) => a[1] - b[1]);
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(sorted)));
  } catch {
    /* storage may be unavailable (private mode) */
  }
}

/** Sort key comparator: ordered agents first by explicit rank, then fallback. */
export function byUserOrder<T extends { id: string }>(
  order: OrderMap,
  fallback: (a: T, b: T) => number,
): (a: T, b: T) => number {
  return (a, b) => {
    const oa = order.get(a.id);
    const ob = order.get(b.id);
    if (oa !== undefined && ob !== undefined) return oa - ob || a.id.localeCompare(b.id);
    if (oa !== undefined) return -1;
    if (ob !== undefined) return 1;
    return fallback(a, b);
  };
}

function nextSlot(order: OrderMap): number {
  const max = Math.max(0, ...order.values());
  return max + 10;
}

/** Pin an agent: assign the next free slot (topmost position among ordered). */
export function pin(order: OrderMap, id: string): OrderMap {
  const next = new Map(order);
  // Shift existing entries down by ten to open a top slot.
  for (const [key, value] of next) next.set(key, value + 10);
  next.set(id, 10);
  return next;
}

export function unpin(order: OrderMap, id: string): OrderMap {
  const next = new Map(order);
  next.delete(id);
  return next;
}

/** Move one position within the ordered block; no-op at the edges. */
function step(order: OrderMap, id: string, delta: -1 | 1): OrderMap {
  const ranked = [...order.entries()].sort((a, b) => a[1] - b[1]);
  const index = ranked.findIndex(([key]) => key === id);
  if (index < 0) return order;
  const target = index + delta;
  if (target < 0 || target >= ranked.length) return order;

  const next = new Map(order);
  const other = ranked[target] as [string, number];
  const own = ranked[index] as [string, number];
  next.set(id, other[1]);
  next.set(other[0], own[1]);
  return next;
}

export const moveUp = (order: OrderMap, id: string): OrderMap => step(order, id, -1);
export const moveDown = (order: OrderMap, id: string): OrderMap => step(order, id, 1);

/** Compact values to tens after any mutation, keeping headroom for inserts. */
export function normalize(order: OrderMap): OrderMap {
  const ranked = [...order.entries()].sort((a, b) => a[1] - b[1]);
  const next = new Map(order);
  ranked.forEach(([key], index) => next.set(key, (index + 1) * 10));
  return next;
}

/** Whether the agent has an explicit position (controls pin/unpin toggle). */
export function isOrdered(order: OrderMap, id: string): boolean {
  return order.has(id);
}

/** Edge flags for the up/down buttons. */
export function edges(order: OrderMap, id: string): { top: boolean; bottom: boolean } {
  const ranked = [...order.entries()].sort((a, b) => a[1] - b[1]);
  const index = ranked.findIndex(([key]) => key === id);
  return { top: index <= 0, bottom: index < 0 || index >= ranked.length - 1 };
}

export { nextSlot };
