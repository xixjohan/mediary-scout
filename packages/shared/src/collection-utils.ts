/**
 * 轻量级无依赖通用工具：
 * - `escapeRegExp`：安全转义用户输入的正则元字符，避免 `new RegExp(input)` 崩盘或注入。
 * - `BoundedTtlMap`：基于 ES Map 插入序的定长 LRU + TTL 缓存，防止进程内 Map 单调膨胀。
 * - `mapWithConcurrency`：受控并发映射（类 p-limit），避免全串行慢速或 Promise.all 打爆上游。
 */

export function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface BoundedTtlMapOptions {
  maxEntries: number;
  ttlMs: number;
  now?: () => number;
}

interface BoundedTtlEntry<V> {
  value: V;
  expiresAt: number;
}

export class BoundedTtlMap<K, V> {
  private readonly store = new Map<K, BoundedTtlEntry<V>>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: BoundedTtlMapOptions) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries));
    this.ttlMs = Math.max(0, options.ttlMs);
    this.now = options.now ?? (() => Date.now());
  }

  get(key: K): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    // 刷新 LRU 位置
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key: K, value: V, ttlMsOverride?: number): void {
    const ttl = ttlMsOverride !== undefined ? Math.max(0, ttlMsOverride) : this.ttlMs;
    const now = this.now();
    if (this.store.has(key)) {
      this.store.delete(key);
    }
    this.store.set(key, { value, expiresAt: now + ttl });
    this.evict(now);
  }

  delete(key: K): boolean {
    return this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  prune(now = this.now()): number {
    let removed = 0;
    for (const [key, entry] of this.store) {
      if (now >= entry.expiresAt) {
        this.store.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  get size(): number {
    return this.store.size;
  }

  private evict(now: number): void {
    if (this.store.size <= this.maxEntries) return;
    this.prune(now);
    while (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next();
      if (oldest.done) break;
      this.store.delete(oldest.value);
    }
  }
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.floor(concurrency));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await worker(items[idx] as T, idx);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}
