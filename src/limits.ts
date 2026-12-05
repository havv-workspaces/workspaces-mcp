/** Upper bound for one tool response (serialized with the same 2-space indent the server sends). */
export const MAX_RESPONSE_BYTES = 64 * 1024;
/** Lists longer than this are cut and reported in `limits.omitted`. */
export const MAX_ITEMS = 50;

export interface Limits {
  /** The payload was shortened to fit MAX_RESPONSE_BYTES. */
  truncated: boolean;
  /** Entries (usually submodule paths) whose command hit its timeout. */
  timedOut: string[];
  /** Per list name, how many items were left out. */
  omitted: Record<string, number>;
}

export const newLimits = (): Limits => ({ truncated: false, timedOut: [], omitted: {} });

const isClean = (l: Limits): boolean => !l.truncated && l.timedOut.length === 0 && Object.keys(l.omitted).length === 0;
const size = (v: unknown): number => Buffer.byteLength(JSON.stringify(v, null, 2), "utf8");

/** Keep the first MAX_ITEMS items; record what was left out under `key`. */
export function capList<T>(items: T[], key: string, limits: Limits): T[] {
  if (items.length <= MAX_ITEMS) return items;
  limits.omitted[key] = (limits.omitted[key] ?? 0) + (items.length - MAX_ITEMS);
  return items.slice(0, MAX_ITEMS);
}

const MARK = "\n...[truncated]...";

/** Cut the longest string value (recursively) until the whole payload fits. */
function shrinkStrings(obj: Record<string, unknown>, budget: number): boolean {
  let guard = 0;
  while (size(obj) > budget && guard++ < 200) {
    let best: { holder: Record<string, unknown>; key: string; len: number } | null = null;
    const walk = (o: unknown): void => {
      if (o === null || typeof o !== "object") return;
      for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
        if (typeof v === "string") {
          if (v.length > (best?.len ?? 0)) best = { holder: o as Record<string, unknown>, key: k, len: v.length };
        } else walk(v);
      }
    };
    walk(obj);
    const b = best as { holder: Record<string, unknown>; key: string; len: number } | null;
    if (!b || b.len <= MARK.length + 64) return false;
    const over = size(obj) - budget;
    const keep = Math.max(64, b.len - over - 1024);
    b.holder[b.key] = (b.holder[b.key] as string).slice(0, keep) + MARK;
  }
  return size(obj) <= budget;
}

/**
 * Make a tool payload safe to send. Clean payloads that fit are returned as-is (no new fields, so existing
 * callers see no change). Otherwise arrays become `{ items, limits }` and objects get a `limits` field.
 */
export function fitResponse(payload: unknown, limits: Limits): unknown {
  if (isClean(limits) && size(payload) <= MAX_RESPONSE_BYTES) return payload;
  const reserve = 1024; // room for the `limits` block
  const budget = MAX_RESPONSE_BYTES - reserve;
  if (Array.isArray(payload)) {
    let items = payload.slice();
    while (items.length > 0 && size({ items }) > budget) items = items.slice(0, Math.max(0, Math.floor(items.length * 0.8) - 1));
    if (items.length < payload.length) {
      limits.omitted.items = (limits.omitted.items ?? 0) + (payload.length - items.length);
      limits.truncated = true;
    }
    return { items, limits };
  }
  if (payload !== null && typeof payload === "object") {
    const obj = structuredClone(payload) as Record<string, unknown>;
    if (size(obj) > budget) {
      limits.truncated = true;
      shrinkStrings(obj, budget);
    }
    obj.limits = limits;
    return obj;
  }
  return payload;
}
