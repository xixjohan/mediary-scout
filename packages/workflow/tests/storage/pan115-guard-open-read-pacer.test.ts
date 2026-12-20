import { describe, expect, it, vi } from "vitest";
import { Pan115ApiGuard } from "../../src/index.js";
import { Pan115UnifiedStorageApi } from "../../src/storage/pan115-unified-api.js";
import type { Pan115OpenClient } from "../../src/storage/pan115-open-client.js";
import type { Pan115StorageApi } from "../../src/storage/pan115-types.js";

describe("Pan115 open read pacing", () => {
  it("paces Open API read calls with openReadDelayMs while keeping Cookie calls at minDelayMs", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const guard = new Pan115ApiGuard({
      minDelayMs: 1_200,
      openReadDelayMs: 350,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });

    await guard.run("listItems", async () => [], { useOpenReadPacer: true });
    await guard.run("listItems", async () => [], { useOpenReadPacer: true });
    await guard.run("receiveShare", async () => ({ ok: true, message: "ok" }));
    await guard.run("receiveShare", async () => ({ ok: true, message: "ok" }));

    // Open read #2 waited 350ms; Cookie receiveShare #2 waited 1200ms.
    expect(sleeps).toEqual([350, 1_200]);
    expect(guard.callsSpent()).toBe(4);
  });

  it("disables usesOpenReadEngine for 60s after falling back from Open API to Cookie", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-20T00:00:00Z"));
      const openApi = {
        listItems: vi.fn(async () => {
          throw new Error("open api transient error");
        }),
      } as unknown as Pan115OpenClient;
      const cookieApi = {
        listItems: vi.fn(async () => []),
      } as unknown as Pan115StorageApi;

      const unified = new Pan115UnifiedStorageApi({ openApi, cookieApi });
      expect(unified.usesOpenReadEngine()).toBe(true);

      await unified.listItems({ directoryId: "123" });
      expect(unified.usesOpenReadEngine()).toBe(false);

      vi.advanceTimersByTime(59_000);
      expect(unified.usesOpenReadEngine()).toBe(false);

      vi.advanceTimersByTime(2_000);
      expect(unified.usesOpenReadEngine()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
