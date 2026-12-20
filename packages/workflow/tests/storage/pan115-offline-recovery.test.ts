import { describe, expect, it, vi } from "vitest";
import {
  classifyDuplicateOfflineTask,
  reconcileDuplicateOfflineTask,
} from "../../src/storage/pan115-offline-recovery.js";
import type { Pan115OfflineTask } from "../../src/storage/storage-115-executor.js";

const baseTask = (over: Partial<Pan115OfflineTask> = {}): Pan115OfflineTask => ({
  infoHash: "abc123",
  name: "Test.Show.S01E01.mkv",
  percentDone: 0,
  status: 1,
  statusText: "等待中",
  url: "magnet:?xt=urn:btih:abc123",
  ...over,
});

describe("pan115-offline-recovery", () => {
  it("classifies duplicate offline task states accurately", () => {
    expect(classifyDuplicateOfflineTask(null)).toBe("missing");
    expect(classifyDuplicateOfflineTask(baseTask({ statusText: "下载成功", percentDone: 0 }))).toBe("completed_elsewhere");
    expect(classifyDuplicateOfflineTask(baseTask({ statusText: "完成", percentDone: 100 }))).toBe("completed_elsewhere");
    expect(classifyDuplicateOfflineTask(baseTask({ status: 2, statusText: "下载中" }))).toBe("in_progress");
    expect(classifyDuplicateOfflineTask(baseTask({ status: -1, statusText: "任务失败" }))).toBe("failed");
  });

  it("marks completed_elsewhere without deleting the user's task", async () => {
    const removeTask = vi.fn();
    const resubmit = vi.fn();
    const out = await reconcileDuplicateOfflineTask({
      infoHash: "abc123",
      initialAction: { ok: true, alreadyTransferred: true, message: "任务已存在" },
      findTask: async () => baseTask({ statusText: "下载成功" }),
      removeTask,
      resubmit,
      isRiskControlError: () => false,
    });
    expect(out.offlineTaskComplete).toBe(true);
    expect(out.note).toContain("DUPLICATE_OFFLINE_TASK:completed_elsewhere");
    expect(removeTask).not.toHaveBeenCalled();
    expect(resubmit).not.toHaveBeenCalled();
  });

  it("safely removes a confirmed failed task and retries once", async () => {
    const removeTask = vi.fn(async () => ({ ok: true, message: "removed" }));
    const resubmit = vi.fn(async () => ({ ok: true, message: "re-added" }));
    const out = await reconcileDuplicateOfflineTask({
      infoHash: "abc123",
      initialAction: { ok: true, alreadyTransferred: true, message: "任务已存在" },
      findTask: async () => baseTask({ status: -1, statusText: "下载失败" }),
      removeTask,
      resubmit,
      isRiskControlError: () => false,
    });
    expect(removeTask).toHaveBeenCalledWith("abc123");
    expect(resubmit).toHaveBeenCalledTimes(1);
    expect(out.action.message).toBe("re-added");
    expect(out.createdByThisCall).toBe(true);
    expect(out.note).toBeNull();
  });
});
