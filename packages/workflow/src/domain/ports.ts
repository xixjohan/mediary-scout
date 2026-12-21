import type {
  PackageTreeFile,
  ResourceCandidate,
  ResourceSnapshot,
  TransferAttempt,
  VerifiedFile,
} from "./domain.js";

export interface ResourceProvider {
  /**
   * `workflowRunId`, when given, namespaces the returned snapshot/candidate ids
   * to that run. Content-hashing providers (PanSou) otherwise yield the SAME id
   * for identical results across runs, so a re-acquisition collides on the
   * global resource_snapshots primary key and the second run's snapshot is lost
   * — the same reason transfer-attempt ids are run-scoped.
   */
  search(input: { keyword: string; workflowRunId?: string }): Promise<ResourceSnapshot>;
}

/** A video file whose name exposes no episode identity — invisible to verification until rescued. */
export interface UnparsedVideoFile {
  providerFileId: string;
  name: string;
  sizeBytes: number;
}

export interface StorageExecutor {
  createDirectory(input: { name: string; parentId: string }): Promise<string>;
  listVideoFiles(directoryId: string): Promise<VerifiedFile[]>;
  /** Video files in the directory whose names expose no parseable episode code. */
  listUnparsedVideoFiles(directoryId: string): Promise<UnparsedVideoFile[]>;
  /** Rename a single file in place (same directory). */
  renameFile(input: { directoryId: string; fileId: string; newName: string }): Promise<void>;
  transfer(input: {
    workflowRunId: string;
    directoryId: string;
    candidate: ResourceCandidate;
  }): Promise<TransferAttempt>;
  flattenDirectory(directoryId: string): Promise<{ moved: string[]; removed: string[] }>;
  deleteFiles(input: { directoryId: string; fileIds: string[] }): Promise<{ deleted: string[] }>;
  /** Remove an ephemeral directory (e.g. a staging dir) and everything under it.
   *  Refuses protected/root/parent directories — only sub-directories inside the
   *  write scope may be removed. */
  removeDirectory(directoryId: string): Promise<{ removed: boolean }>;
  /** Optional batched directory removal for brands supporting multi-id delete (e.g. 115).
   *  Each id must still pass the exact same write-scope & protected-root checks. */
  removeDirectories?(directoryIds: string[]): Promise<{ removed: string[]; failed: string[] }>;
  /** Path-preserving recursive snapshot of a staging directory (all files, not just videos). */
  listTree(input: { directoryId: string; maxDepth?: number }): Promise<PackageTreeFile[]>;
  /** Recursive subdirectories under a directory (path relative to it) — the source
   *  of the wrapper-dir handle the flatten step removes. */
  listSubdirectories(input: { directoryId: string; maxDepth?: number }): Promise<Array<{ id: string; path: string }>>;
  /** Immediate child directories (one level, NOT recursive) — safe on root/parent
   *  dirs (single listing, no rate-limit fan-out). Used by find-or-create dir
   *  provisioning, which must read the children of an account root. */
  listChildDirectories(directoryId: string): Promise<Array<{ id: string; name: string }>>;
  /** Move files (by provider file id) into a target directory inside the write scope. */
  moveFiles(input: { fileIds: string[]; targetDirectoryId: string }): Promise<{ moved: string[] }>;
  /** Authorize ONE exact directory as a write target for THIS executor instance.
   *
   *  Only the owner-directed ingest path calls it: the operator picked the
   *  directory explicitly, and it may legitimately sit outside the media library
   *  (e.g. a temporary holding folder). Two deliberate limits: the id is exact
   *  (it does not widen to children or siblings), and it is a no-op when the
   *  executor has no configured scope (that mode already allows everything, so
   *  adding one id would NARROW it to a single directory). Executors that do not
   *  distinguish write scope omit the method. */
  authorizeWriteTarget?(directoryId: string): void;
  /** Cumulative 115 API calls made so far — feeds the per-step trace AND the agent
   *  loop's budget soft-warning. Optional: only the real 115 executor implements it;
   *  fakes/sims omit it. */
  apiCallCount?(): number;
  /** 本次运行内有月度限额的调用次数（下载类）。与 apiCallCount 同为 per-run
   *  口径，独立计数、不相加减。Optional：只有真实 115 executor 实现。 */
  downloadApiCallCount?(): number;
  /** The agent-facing 115 call budget (hard limit minus the harness cleanup
   *  reserve). The agent loop derives its SOFT warning from this. Optional
   *  (real 115 executor only). */
  apiCallBudget?(): number;
  /** Run `fn` on the harness cleanup reserve. Executors without a per-run budget
   *  omit it; withStagingCleanup uses it when present. */
  withCleanupBudget?<T>(fn: () => Promise<T>): Promise<T>;
  /** Fork a run-scoped executor that shares drive-level rate limiting and circuit-breaker
   *  state while resetting per-run call budgets (`callCount = 0`). Prevents one patrol
   *  sweep from exhausting a shared 300-call guard across multiple titles. */
  forkForRun?(): StorageExecutor;
  /** Subtitle direct-link landing. Submits the http url as a drive offline task
   *  and confirms the named file landed via listTree (NOT listVideoFiles —
   *  subtitle extensions are invisible to that path). Optional AND the
   *  capability gate: the orchestrator enables the whole subtitle flow iff this
   *  method exists on the executor (today 115 / 光鸭 / 123 implement it; 夸克 and
   *  天翼 have no offline-download API — implementing it lights subtitles up with
   *  zero other wiring). */
  transferSubtitleUrl?(input: {
    url: string;
    filename: string;
    directoryId: string;
    workflowRunId: string;
  }): Promise<TransferAttempt>;
  /** Batch subtitle landing — submits EVERY file up front and confirms landings
   *  with ONE directory listing per poll round for all of them. Brands whose
   *  per-file cost is dominated by the landing poll (115: the 2026-09-20 LIAR GAME
   *  run spent 260 of 300 calls on one 22-file package) implement it; the V2
   *  adapter uses it when present and otherwise loops transferSubtitleUrl. Returns
   *  one attempt per input file, in input order. Optional: the capability gate stays
   *  transferSubtitleUrl. */
  transferSubtitleUrls?(input: {
    files: Array<{ url: string; filename: string }>;
    directoryId: string;
    workflowRunId: string;
  }): Promise<TransferAttempt[]>;
  /** 字幕上传落地（不消耗云下载配额）：本地下载字幕内容，算 SHA1，走
   *  `/open/upload/init`；秒传命中即完成。任何失败都返回明确的降级信号
   *  （unavailable / needs_object_storage），调用方回退到 transferSubtitleUrls。
   *  Optional：只有实现了上传能力的 executor 提供；缺失即整条上传路径不可用。 */
  uploadSubtitle?(input: {
    url: string;
    filename: string;
    directoryId: string;
  }): Promise<
    | { outcome: "landed"; fileId?: string }
    | { outcome: "needs_object_storage" }
    | { outcome: "unavailable"; reason: string }
  >;
}
