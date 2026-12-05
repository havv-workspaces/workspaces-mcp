/** Max concurrent git processes spawned per tool call. */
export const GIT_CONCURRENCY = 6;

/** Like Promise.all(items.map(fn)) but runs at most `limit` calls at once; result order follows `items`. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i] as T, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/**
 * Like mapLimit, but items not started before `deadlineMs` (measured from the call) are not run: `onSkip(item)`
 * stands in for their result. `fn` receives the time left so it can shorten its own timeouts.
 */
export async function mapLimitDeadline<T, R>(
  items: readonly T[],
  limit: number,
  deadlineMs: number,
  fn: (item: T, remainingMs: number) => Promise<R>,
  onSkip: (item: T) => R,
): Promise<R[]> {
  const start = Date.now();
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      const left = deadlineMs - (Date.now() - start);
      out[i] = left <= 0 ? onSkip(items[i] as T) : await fn(items[i] as T, left);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}
