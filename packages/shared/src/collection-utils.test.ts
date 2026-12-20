import { describe, expect, it } from "vitest";
import { BoundedTtlMap, escapeRegExp, mapWithConcurrency } from "./collection-utils.js";

describe("collection-utils", () => {
  it("escapes regex metacharacters", () => {
    const raw = "C++ [1080p] (2025) a.b? *foo$^|\\";
    const re = new RegExp(escapeRegExp(raw), "i");
    expect(re.test(raw)).toBe(true);
    expect(re.test("C++ 1080p 2025 axb foo")).toBe(false);
  });

  it("evicts expired and least-recently-used entries in BoundedTtlMap", () => {
    let clock = 1000;
    const map = new BoundedTtlMap<string, number>({
      maxEntries: 2,
      ttlMs: 100,
      now: () => clock,
    });
    map.set("a", 1);
    clock = 1010;
    map.set("b", 2);
    // Access "a" so "b" becomes LRU
    expect(map.get("a")).toBe(1);
    clock = 1020;
    map.set("c", 3);
    expect(map.size).toBe(2);
    expect(map.get("b")).toBeUndefined();
    expect(map.get("a")).toBe(1);
    expect(map.get("c")).toBe(3);
    // Expire "a" and "c"
    clock = 1200;
    expect(map.get("a")).toBeUndefined();
    expect(map.prune()).toBe(1);
    expect(map.size).toBe(0);
  });

  it("runs mapWithConcurrency preserving order and respecting limit", async () => {
    let active = 0;
    let peak = 0;
    const items = [10, 20, 30, 40, 50];
    const results = await mapWithConcurrency(items, 2, async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      return item * 2;
    });
    expect(results).toEqual([20, 40, 60, 80, 100]);
    expect(peak).toBeLessThanOrEqual(2);
  });
});
