import {
  SingleFlight,
  StrmScanner,
  resolveEffectiveStrmBaseUrl,
  resolveStrmOutputPath,
  type StrmScanResult,
} from "@media-track/workflow";
import {
  getWorkflowRepository,
  getMediaServerCoordinator,
} from "../../../composition/runtime-container";
import { getAccountDriveFileManager } from "../../storage-drives";

const strmTaskSingleFlight = new SingleFlight<StrmScanExecutionResult>();

export interface StrmScanExecutionResult {
  ok: boolean;
  scanResult?: StrmScanResult | undefined;
  recordId?: string | undefined;
  errorMessage?: string | undefined;
}

function createProgressReporter(
  repo: ReturnType<typeof getWorkflowRepository>,
  recordId: string | undefined,
) {
  let lastProgressWrite = 0;
  return async (p: any) => {
    const now = Date.now();
    if ((p.percent === 100 || p.percent <= 5 || now - lastProgressWrite >= 300) && recordId) {
      lastProgressWrite = now;
      await repo
        .updateStrmExecutionRecord({
          id: recordId,
          currentProgressPercent: p.percent,
          currentStepMessage: p.message ?? null,
          scannedCount: p.scannedCount,
          generatedCount: p.generatedCount,
          updatedCount: p.updatedCount,
          removedCount: p.removedCount,
        })
        .catch(() => {});
    }
  };
}

async function finishScanSuccess(
  repo: ReturnType<typeof getWorkflowRepository>,
  taskId: string,
  accountId: string,
  recordId: string | undefined,
  scanResult: StrmScanResult,
  startTime: number,
) {
  await repo.updateStrmTask({
    id: taskId,
    accountId,
    status: "idle",
    lastScanAt: new Date().toISOString(),
    lastScanStatus: "succeeded",
    lastErrorMessage: null,
  });

  if (recordId) {
    await repo
      .updateStrmExecutionRecord({
        id: recordId,
        status: "succeeded",
        currentProgressPercent: 100,
        // 优先展示「本轮为什么没删」——`removedCount: 0` 若没有解释，用户无法
        // 区分「没有孤儿」与「没跑清理」。
        currentStepMessage:
          scanResult.cleanupSkippedReason ?? scanResult.protectReason ?? "扫描同步完成",
        scannedCount: scanResult.scannedCount,
        generatedCount: scanResult.generatedCount,
        updatedCount: scanResult.updatedCount,
        removedCount: scanResult.removedCount,
        durationMs: Date.now() - startTime,
      })
      .catch(() => {});
  }

  // 生成与删除都要通知媒体服务器。只通知生成时，被删掉的条目要等下一次全库
  // 扫描才消失——期间用户点开是 404（这正是本缺陷的用户可见症状）。
  const changedPaths = [...scanResult.generatedPaths, ...scanResult.removedPaths];
  if (changedPaths.length > 0) {
    getMediaServerCoordinator().notifyFilesChanged(accountId, changedPaths);
  }
}

async function finishScanFailure(
  repo: ReturnType<typeof getWorkflowRepository>,
  taskId: string,
  accountId: string,
  recordId: string | undefined,
  errorMsg: string,
  startTime: number,
) {
  await repo
    .updateStrmTask({
      id: taskId,
      accountId,
      status: "error",
      lastScanAt: new Date().toISOString(),
      lastScanStatus: "failed",
      lastErrorMessage: errorMsg,
    })
    .catch(() => {});

  if (recordId) {
    await repo
      .updateStrmExecutionRecord({
        id: recordId,
        status: "failed",
        errorMessage: errorMsg,
        durationMs: Date.now() - startTime,
      })
      .catch(() => {});
  }
}

export async function executeStrmTaskScan(
  taskId: string,
  accountId: string,
  options?: {
    triggerSource?: "manual" | "interval";
    baseUrl?: string;
  },
): Promise<StrmScanExecutionResult> {
  const flightKey = `${accountId}:${taskId}`;
  return strmTaskSingleFlight.do(flightKey, async () => {
    const repo = getWorkflowRepository();
    const task = await repo.getStrmTask(taskId, accountId);
    if (!task) {
      return { ok: false, errorMessage: "STRM 任务不存在" };
    }

    const triggerSource = options?.triggerSource ?? "manual";
    const baseUrl = await resolveEffectiveStrmBaseUrl(repo, options?.baseUrl);
    const scanner = new StrmScanner();
    const startTime = Date.now();
    let recordId: string | undefined;

    try {
      try {
        const rec = await repo.createStrmExecutionRecord({
          taskId: task.id,
          taskName: task.name,
          accountId,
          triggerSource,
          status: "running",
          currentProgressPercent: 0,
          currentStepMessage: "任务启动中...",
        });
        recordId = rec.id;
      } catch {
        // non-blocking
      }

      await repo.updateStrmTask({
        id: task.id,
        accountId,
        status: "running",
      });

      const fileManager = await getAccountDriveFileManager(accountId, task.storageId);
      if (!fileManager) {
        const errorMsg = "网盘未连接或凭据已失效";
        await finishScanFailure(repo, task.id, accountId, recordId, errorMsg, startTime);
        return { ok: false, errorMessage: errorMsg, recordId };
      }

      // 在遍历远端网盘之前先校验 localOutputDir，避免配置错误时白白浪费远端扫描耗时。
      resolveStrmOutputPath(task.localOutputDir);

      const onProgress = createProgressReporter(repo, recordId);
      const scanResult = await scanner.runScan({
        task,
        storage: fileManager,
        baseUrl,
        onProgress,
      });

      if (scanResult.traversalError) {
        const errorMsg =
          scanResult.cleanupSkippedReason ?? `远端目录遍历失败：${scanResult.traversalError}`;
        await finishScanFailure(repo, task.id, accountId, recordId, errorMsg, startTime);
        return { ok: false, scanResult, errorMessage: errorMsg, recordId };
      }

      await finishScanSuccess(repo, task.id, accountId, recordId, scanResult, startTime);
      return { ok: true, scanResult, recordId };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      await finishScanFailure(repo, task.id, accountId, recordId, errorMsg, startTime);
      return { ok: false, errorMessage: errorMsg, recordId };
    }
  });
}

/**
 * 扫描并执行所有到期的周期性 STRM 任务
 */
export async function runDueStrmTasks(accountId?: string): Promise<number> {
  const repo = getWorkflowRepository();
  const targetAccountId = accountId ?? "acct_default";
  let count = 0;
  try {
    const tasks = await repo.listStrmTasks(targetAccountId);
    const activeTasks = tasks.filter(
      (t) => t.status !== "paused" && t.status !== "running" && t.isActive,
    );
    const now = Date.now();

    for (const task of activeTasks) {
      const flightKey = `${targetAccountId}:${task.id}`;
      if (strmTaskSingleFlight.has(flightKey)) continue;
      const intervalMs = (task.scanIntervalMinutes || 360) * 60 * 1000;
      const lastScanTime = task.lastScanAt ? Date.parse(task.lastScanAt) : 0;
      if (now - lastScanTime >= intervalMs) {
        await executeStrmTaskScan(task.id, targetAccountId, { triggerSource: "interval" });
        count++;
      }
    }
  } catch (err) {
    console.error("[runDueStrmTasks] failed:", err);
  }
  return count;
}
