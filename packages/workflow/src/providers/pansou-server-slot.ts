/**
 * Per-server concurrency limiter shared across all PanSouResourceProvider instances
 * in the same Node.js process.
 *
 * PanSou fans each search out to dozens of channels and starts returning HTTP 502
 * above ~4 simultaneous requests; queueing here prevents parallel runs from
 * falsely reporting the source as unreachable.
 */
export const MAX_IN_FLIGHT_PER_SERVER = 2;
export const MAX_WAITERS_PER_SERVER = 10;
export const DEFAULT_SLOT_WAIT_TIMEOUT_MS = 30_000;

interface ServerWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
}

const serverSlots = new Map<string, { inFlight: number; waiters: ServerWaiter[] }>();

export function _resetPanSouServerSlotsForTests(): void {
  serverSlots.clear();
}

export async function withPanSouServerSlot<T>(
  baseURL: string,
  call: () => Promise<T>,
  options?: { slotTimeoutMs?: number | undefined } | undefined,
): Promise<T> {
  const timeoutMs = options?.slotTimeoutMs ?? DEFAULT_SLOT_WAIT_TIMEOUT_MS;
  let slot = serverSlots.get(baseURL);
  if (!slot) {
    slot = { inFlight: 0, waiters: [] };
    serverSlots.set(baseURL, slot);
  }
  if (slot.inFlight >= MAX_IN_FLIGHT_PER_SERVER) {
    if (slot.waiters.length >= MAX_WAITERS_PER_SERVER) {
      throw new Error(
        `PANSOU_QUEUE_OVERFLOW: PanSou 服务器 [${baseURL}] 排队请求过多 (${slot.waiters.length})，已超过上限 ${MAX_WAITERS_PER_SERVER}，拒绝入队`,
      );
    }
    await new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      const waiter: ServerWaiter = {
        resolve: () => {
          if (timer) clearTimeout(timer);
          resolve();
        },
        reject: (err: Error) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
      };
      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          const idx = slot!.waiters.indexOf(waiter);
          if (idx !== -1) {
            slot!.waiters.splice(idx, 1);
          }
          reject(
            new Error(
              `PANSOU_SLOT_TIMEOUT: 等待 PanSou [${baseURL}] 搜索通道超时 (${timeoutMs}ms)`,
            ),
          );
        }, timeoutMs);
      }
      slot!.waiters.push(waiter);
    });
  } else {
    slot.inFlight += 1;
  }
  try {
    return await call();
  } finally {
    const next = slot.waiters.shift();
    if (next) {
      next.resolve();
    } else if ((slot.inFlight -= 1) === 0) {
      serverSlots.delete(baseURL);
    }
  }
}
