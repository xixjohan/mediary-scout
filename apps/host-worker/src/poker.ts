/**
 * Worker 宿主（任务单 S2.1）：把常驻 drain 循环搬出 Next 服务进程。
 *
 * 宿主是个极简 poker——HTTP poke web 的 /api/workflows/run-next（认领并跑一个
 * 任务）与 /api/workflows/run-type3（每日巡检，服务端自行按天闸门）。两条路由
 * 本就带 worker secret 鉴权（worker-api-guard.ts），因此宿主零代码共享、零数据库
 * 访问：web 保留全部业务逻辑，常驻循环则完全离开 Next 进程——P1
 * （Next 进程内嵌常驻 Worker）的解药。
 *
 * 语义对齐原进程内循环（apps/web/lib/background-worker.ts）：
 *   - 非 idle（刚跑完一个）立即再 poke，不等节流；
 *   - idle 才睡 pollMs；
 *   - 网络错误不炸进程：记日志 + 退避后继续；
 *   - 巡检按 sweepEveryMs 节流（服务端还有按天闸门，双保险）。
 */
export interface PokerDeps {
  /** web 服务基址，如 http://web:3000（compose 服务名）或 http://127.0.0.1:3000。 */
  baseUrl: string;
  /** 与 web 的 MEDIA_TRACK_WORKER_SECRET 一致；多用户模式必配。 */
  workerSecret: string | undefined;
  /** idle 时的轮询间隔（ms）。 */
  pollMs: number;
  /** 巡检 poke 的最小间隔（ms）。 */
  sweepEveryMs: number;
  /** 单次 HTTP poke 的超时时间（ms），默认 60s，防止 Web 挂死冻结 worker。 */
  timeoutMs?: number;
  /** 巡检失败后的短退避重试间隔（ms），默认 60s，避免睡满 sweepEveryMs（15 分钟）。 */
  sweepRetryBackoffMs?: number;
  /** 可注入的 fetch（测试）。 */
  fetchImpl: typeof fetch;
  /** 可注入的等待（测试）。 */
  sleep: (ms: number) => Promise<void>;
  /** 可注入的时钟（测试）。 */
  now: () => number;
  log: (message: string) => void;
}

export interface WorkerPoker {
  /** 单轮：先按需 poke 巡检，再 drain 到 idle。 */
  tick: () => Promise<void>;
  /** 常驻循环，直到 stop()。 */
  run: () => Promise<void>;
  stop: () => void;
}

const DEFAULT_POKE_TIMEOUT_MS = 60_000;
const DEFAULT_SWEEP_RETRY_BACKOFF_MS = 60_000;

/**
 * 与 packages/workflow/src/domain/fetch-with-timeout.ts 语义一致：
 * host-worker 保持零依赖不引入 workspace 包，直接用原生 AbortSignal.timeout。
 */
async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return fetchImpl(url, { ...init, signal });
}

export function createWorkerPoker(deps: PokerDeps): WorkerPoker {
  let stopped = false;
  let lastSweepAt = Number.NEGATIVE_INFINITY;
  let nextSweepRetryAt = Number.NEGATIVE_INFINITY;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_POKE_TIMEOUT_MS;
  const sweepRetryBackoffMs = deps.sweepRetryBackoffMs ?? DEFAULT_SWEEP_RETRY_BACKOFF_MS;

  async function poke(path: string): Promise<{ ok: boolean; status: number; body: string }> {
    const headers: Record<string, string> = {};
    if (deps.workerSecret) {
      headers["x-media-track-worker-secret"] = deps.workerSecret;
    }
    const response = await fetchWithTimeout(
      deps.fetchImpl,
      `${deps.baseUrl}${path}`,
      {
        method: "POST",
        headers,
      },
      timeoutMs,
    );
    return { ok: response.ok, status: response.status, body: await response.text() };
  }

  function isIdle(body: string): boolean {
    try {
      const parsed = JSON.parse(body) as { status?: unknown } | null;
      if (!parsed || typeof parsed !== "object" || typeof parsed.status !== "string") {
        deps.log(`[host-worker] unexpected run-next payload (treating as idle): ${body.slice(0, 200)}`);
        return true;
      }
      return parsed.status === "idle";
    } catch {
      // 非 JSON 响应必须按 idle 处理并等待 pollMs，避免无限 tight-loop 轰炸 /run-next。
      deps.log(`[host-worker] non-JSON run-next response (treating as idle): ${body.slice(0, 200)}`);
      return true;
    }
  }

  async function sweepIfDue(): Promise<void> {
    const now = deps.now();
    if (now - lastSweepAt < deps.sweepEveryMs || now < nextSweepRetryAt) {
      return;
    }
    try {
      const result = await poke("/api/workflows/run-type3");
      if (!result.ok) {
        nextSweepRetryAt = deps.now() + sweepRetryBackoffMs;
        deps.log(`[host-worker] sweep poke failed (HTTP ${result.status}): ${result.body.slice(0, 200)}`);
        return;
      }
      lastSweepAt = deps.now();
      nextSweepRetryAt = Number.NEGATIVE_INFINITY;
    } catch (error) {
      nextSweepRetryAt = deps.now() + sweepRetryBackoffMs;
      throw error;
    }
  }

  async function drainOnce(): Promise<void> {
    for (;;) {
      const result = await poke("/api/workflows/run-next");
      if (!result.ok) {
        deps.log(`[host-worker] run-next poke failed (HTTP ${result.status}): ${result.body.slice(0, 200)}`);
        return;
      }
      if (isIdle(result.body)) {
        return;
      }
    }
  }

  async function tick(): Promise<void> {
    try {
      await sweepIfDue();
      await drainOnce();
    } catch (error) {
      // 网络抖动 / web 重启中：绝不炸进程，退避后继续。
      deps.log(`[host-worker] poke error: ${error instanceof Error ? error.message : String(error)}`);
    }
    await deps.sleep(deps.pollMs);
  }

  return {
    tick,
    async run() {
      deps.log(`[host-worker] started — poking ${deps.baseUrl} every ${deps.pollMs}ms`);
      while (!stopped) {
        await tick();
      }
      deps.log("[host-worker] stopped");
    },
    stop() {
      stopped = true;
    },
  };
}
