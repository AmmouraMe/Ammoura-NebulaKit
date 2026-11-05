/**
 * A tiny per-isolate TTL memo.
 *
 * A Worker isolate serves many requests, so a value memoized here saves a D1
 * round trip for every request after the first until it expires. It is not
 * shared between isolates or PoPs: a write invalidates the entry in the
 * isolate that made it, and every other isolate sees the change within the
 * TTL. Use it only for data where that staleness is acceptable (hostname
 * routing, site settings), never for auth, money or limits.
 */

export class IsolateCache<V> {
  private readonly entries = new Map<string, { value: V; expires: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 1000,
    private readonly now: () => number = Date.now
  ) {}

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expires <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  set(key: string, value: V): void {
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      // Oldest insertion first: Map keeps insertion order.
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { value, expires: this.now() + this.ttlMs });
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

/** How long hostname routing and site settings may be stale in one isolate. */
export const ISOLATE_MEMO_TTL_MS = 60_000;
