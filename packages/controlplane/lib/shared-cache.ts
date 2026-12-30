/**
 * A short-lived cache of one value, shared by the whole process.
 *
 * On `globalThis` because a production build loads a module twice: once for `server.ts` and its WebSocket
 * server, once in Next.js's own bundle. With a module variable, a Server Action's `invalidate()` clears its
 * own copy only, and the socket side goes on answering from what it had, such as "no kill switch armed".
 */
export interface SharedCache<T> {
  get(): Promise<T>;
  invalidate(): void;
}

interface Slot {
  value?: { data: unknown; at: number };
  loading?: Promise<unknown>;
}

const store = globalThis as unknown as { __sharedCaches?: Map<string, Slot> };

/** The TTL only bounds changes made outside this process. Every write inside it calls `invalidate()`. */
export function sharedCache<T>(name: string, ttlMs: number, load: () => Promise<T>): SharedCache<T> {
  const slots = (store.__sharedCaches ??= new Map<string, Slot>());

  return {
    get() {
      let slot = slots.get(name);
      if (!slot) slots.set(name, (slot = {}));
      if (slot.value && Date.now() - slot.value.at < ttlMs) return Promise.resolve(slot.value.data as T);

      // Concurrent misses share one query, so a fleet reconnecting at once does not issue one each.
      if (!slot.loading) {
        const own = slot;
        own.loading = load()
          .then((data) => {
            own.value = { data, at: Date.now() };
            return data;
          })
          .finally(() => {
            own.loading = undefined;
          });
      }
      return slot.loading as Promise<T>;
    },

    // Dropping the slot, not only its value: a query already running may have read the state before the
    // write, and must not put it back.
    invalidate() {
      slots.delete(name);
    },
  };
}
