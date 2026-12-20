import type { OfflineTaskFacts, ResourceCandidate, TransferOutcome } from "../domain/domain.js";
import { isSystemicTransferBlockMessage } from "../acquisition-v2/transfer-block.js";

/** Structural subset of OfflineActionResult (avoids circular import with storage-115-executor). */
export interface OfflineActionResult {
  ok: boolean;
  message: string;
  alreadyTransferred?: boolean;
  code?: number;
}

/** Structural subset of OfflineTaskSummary (avoids circular import with storage-115-executor). */
export interface OfflineTaskSummary {
  infoHash: string;
  name: string;
  percentDone: number;
  status: number;
  statusText: string;
  url: string;
}

/**
 * 115 离线任务「任务已存在」（errcode 10008）的分类、诊断与安全自愈，
 * 以及传输结果（outcome / message）纯函数归口。
 */
export type DuplicateOfflineTaskState =
  | "completed_elsewhere"
  | "in_progress"
  | "failed"
  | "missing";

export function isOfflineTaskCompleted(task: OfflineTaskSummary): boolean {
  return /成功|完成/.test(task.statusText) || task.percentDone >= 100;
}

export function classifyDuplicateOfflineTask(
  task: OfflineTaskSummary | null,
): DuplicateOfflineTaskState {
  if (!task) return "missing";
  if (isOfflineTaskCompleted(task)) return "completed_elsewhere";
  if (task.status === -1 || task.status === 5 || /失败|fail|error|错误/i.test(task.statusText)) {
    return "failed";
  }
  return "in_progress";
}

export function formatDuplicateOfflineTaskMessage(
  state: DuplicateOfflineTaskState,
  task: OfflineTaskSummary | null,
  fallbackMessage: string,
): string {
  const base = fallbackMessage || "任务已存在";
  const detail = task ? `（任务：${task.name || task.infoHash}，状态：${task.statusText || task.status}）` : "";
  switch (state) {
    case "completed_elsewhere":
      return `[DUPLICATE_OFFLINE_TASK:completed_elsewhere] ${base}${detail}；文件可能已落在其他目录或历史接收目录，需认领或检查`;
    case "in_progress":
      return `[DUPLICATE_OFFLINE_TASK:in_progress] ${base}${detail}；历史离线任务仍在队列/下载中`;
    case "failed":
      return `[DUPLICATE_OFFLINE_TASK:failed] ${base}${detail}；历史离线任务已失败`;
    case "missing":
      return `[DUPLICATE_OFFLINE_TASK:missing] ${base}；任务列表中未找到对应记录，可能为陈旧缓存`;
  }
}

export async function reconcileDuplicateOfflineTask(input: {
  infoHash: string;
  initialAction: OfflineActionResult;
  findTask: (infoHash: string) => Promise<OfflineTaskSummary | null>;
  removeTask: (infoHash: string) => Promise<OfflineActionResult>;
  resubmit: () => Promise<OfflineActionResult>;
  isRiskControlError: (error: unknown) => boolean;
}): Promise<{
  action: OfflineActionResult;
  createdByThisCall: boolean;
  offlineTaskComplete: boolean;
  note: string | null;
}> {
  const existingTask = await input.findTask(input.infoHash);
  const dupState = classifyDuplicateOfflineTask(existingTask);
  if (dupState === "completed_elsewhere") {
    return {
      action: input.initialAction,
      createdByThisCall: false,
      offlineTaskComplete: true,
      note: formatDuplicateOfflineTaskMessage(dupState, existingTask, input.initialAction.message),
    };
  }
  if (dupState === "failed") {
    try {
      const removed = await input.removeTask(input.infoHash);
      if (removed.ok) {
        const retried = await input.resubmit();
        return {
          action: retried,
          createdByThisCall: retried.ok && !retried.alreadyTransferred,
          offlineTaskComplete: false,
          note: null,
        };
      }
    } catch (error) {
      if (input.isRiskControlError(error)) throw error;
    }
  }
  return {
    action: input.initialAction,
    createdByThisCall: false,
    offlineTaskComplete: false,
    note: formatDuplicateOfflineTaskMessage(dupState, existingTask, input.initialAction.message),
  };
}

export function transferOutcome(facts: {
  action: OfflineActionResult;
  materializedFileIds: string[];
  submitError: string | null;
  landingReadFailed: boolean;
  offline: boolean;
  createdByThisCall: boolean;
  offlineTaskComplete: boolean;
  cancellation: OfflineTaskFacts["cancellation"];
}): TransferOutcome {
  if (facts.materializedFileIds.length > 0) return "landed";
  if (facts.submitError !== null || facts.landingReadFailed) return "unknown";
  if (!facts.action.ok && !facts.action.alreadyTransferred) {
    return isSystemicTransferBlockMessage(facts.action.message) ? "account_blocked" : "rejected";
  }
  if (!facts.offline) return "accepted_pending";
  if (!facts.createdByThisCall || facts.offlineTaskComplete) return "accepted_pending";
  if (facts.cancellation === "confirmed") return "instant_miss";
  if (facts.cancellation === "not_attempted") return "accepted_pending";
  return "unknown";
}

export function transferMessage(
  candidate: ResourceCandidate,
  action: OfflineActionResult,
  outcome: TransferOutcome,
  landingReadError: string | null,
  offlineTaskComplete: boolean,
): string {
  switch (outcome) {
    case "landed":
      return action.ok ? action.message : `landed despite response: ${action.message}`;
    case "instant_miss":
      return "115 秒传 miss (instant miss): no cached copy, offline task cancelled";
    case "rejected":
    case "account_blocked":
      return action.message;
    case "unknown":
      if (landingReadError) return `transfer outcome unknown: landing read failed (${landingReadError})`;
      if (!action.ok) return `transfer outcome unknown: ${action.message}`;
      return "transfer outcome unknown: offline task cancellation not confirmed";
    default:
      break;
  }
  if (action.alreadyTransferred) return action.message || "任务已存在";
  if (offlineTaskComplete) return "115 秒传 confirmed (下载成功); file listing lagging";
  const kind = candidate.type === "magnet" ? "offline task" : "transfer";
  return `${kind} accepted; landing pending, not cancelled`;
}
