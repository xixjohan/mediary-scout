import { afterEach, describe, expect, it, vi } from "vitest";

// tmdb-cache (imported by title-hub) marks itself server-only; plain Node has no such package.
// @ts-expect-error Vitest's runtime supports virtual mocks, but its v4 typings omit the option.
vi.mock("server-only", () => ({}), { virtual: true });
import type { PreparedSeriesTarget } from "@media-track/workflow";
import type { DurableJsonCache } from "@media-track/workflow";
import { createTtlMemo } from "../features/catalog/core/series-target-memo";
import { loadSeriesTargetWithCache } from "./title-hub";

const target = { title: { title: "Ok" }, seasons: [], keyword: "Ok" } as unknown as PreparedSeriesTarget;

describe("loadSeriesTargetWithCache", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the TMDB value and the memo keeps it as a success when the durable write throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let now = 1_000;
    let loads = 0;
    const durable: DurableJsonCache = {
      getJson: async () => null,
      setJson: async () => {
        throw new Error("db down");
      },
    };
    const get = createTtlMemo<PreparedSeriesTarget>({
      now: () => now,
      successTtlMs: 50,
      failureTtlMs: 10,
      load: (id) =>
        loadSeriesTargetWithCache(id, durable, async () => {
          loads += 1;
          return target;
        }),
    });

    expect(await get(4)).toEqual(target);
    expect(loads).toBe(1);
    expect(console.error).toHaveBeenCalled();
    now += 10;
    expect(await get(4)).toEqual(target);
    expect(loads).toBe(1);
    now += 40;
    expect(await get(4)).toEqual(target);
    expect(loads).toBe(2);
  });

  it("caches TMDB 404 misses in durable cache without emitting console.warn", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = new Map<string, unknown>();
    let loads = 0;
    const durable: DurableJsonCache = {
      getJson: async <T>(key: string) => (store.has(key) ? (store.get(key) as T) : null),
      setJson: async (key: string, value: unknown) => {
        store.set(key, value);
      },
    };
    const notFound = new Error("All 2 TMDB access(es) returned HTTP 404");
    notFound.name = "TmdbNotFoundError";

    expect(
      await loadSeriesTargetWithCache(693134, durable, async () => {
        loads += 1;
        throw notFound;
      }),
    ).toBeNull();
    expect(loads).toBe(1);
    expect(warnSpy).not.toHaveBeenCalled();

    expect(
      await loadSeriesTargetWithCache(693134, durable, async () => {
        loads += 1;
        throw notFound;
      }),
    ).toBeNull();
    expect(loads).toBe(1);
  });
});
