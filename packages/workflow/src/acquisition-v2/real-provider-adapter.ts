import type { AuditEvent, ResourceSnapshot } from "../domain.js";
import type { ResourceProvider } from "../domain/ports.js";
import { AUTH_ERROR_PREFIX, PanSouAuthError, classifySourceFailure } from "../domain/resource-source-health.js";
import { resourceFingerprintMatches } from "../user-requests.js";
import type { CandidateRegistry } from "./candidate-registry.js";
import { deadLinkKey, type DeadLinkStore } from "./dead-links.js";
import { resourceLinkKey } from "./resource-link.js";
import type { PolicyResource } from "../execution/subscription-policy.js";
import type { ResourceProviderV2, ResourceSnapshotV2, SearchFilterSummary } from "./fake-provider.js";

function filterAuditEvent(snapshot: ResourceSnapshot, keyword: string, summary: SearchFilterSummary): AuditEvent {
  return { type: "resource_filter_applied", message: "候选准入结果", data: {
    keyword, snapshotId: snapshot.id, ...summary,
    sourceStatus: snapshot.sourceHealth?.status ?? "healthy",
    unhealthySources: snapshot.sourceHealth?.unhealthySources ?? [],
  } };
}

function countPolicyRejection(filter: RealResourceProviderV2Options["policyFilter"], name: string, counts: Record<string, number>): void {
  const reason = filter?.rejectReason?.({ name, episodeCode: null }) ?? "policy";
  counts[reason] = (counts[reason] ?? 0) + 1;
}

function logFilterDrops(keyword: string, deadDropped: number, policyDropped: number, rejectedDropped: number): void {
  if (deadDropped > 0) console.log(`[dead-link] filtered ${deadDropped} known-dead candidate(s) from search ${JSON.stringify(keyword)}`);
  if (policyDropped > 0) console.log(`[policy] filtered ${policyDropped} candidate(s) not matching the work's strategy in search ${JSON.stringify(keyword)}`);
  if (rejectedDropped > 0) console.log(`[user-message] filtered ${rejectedDropped} user-rejected candidate(s) from search ${JSON.stringify(keyword)}`);
}

/**
 * Phase 6 — the real PanSou provider as a ResourceProviderV2. It runs the real
 * search, records each candidate's full payload in the shared registry (so the
 * storage adapter can transfer by id), and hands the agent only the V2 view:
 * id, title, postedAt (YYYY-MM-DD) when the payload date is real, and
 * linkHistory when this work has transferred that same link — never the raw
 * url or provider index.
 *
 * The ids the agent sees are short run-local aliases (snapshot `s2`, candidate
 * `s2-14`), not the provider's `pansou_<runId>_<hash>_candidate_14`: the long form
 * was longer than the titles themselves and every search result re-sent it for
 * every row. Persisted snapshots and transfer attempts keep the real ids — the
 * registry resolves an alias back to the real candidate.
 */
export interface RealResourceProviderV2Options {
  provider: ResourceProvider;
  registry: CandidateRegistry;
  /** Run-scopes content-addressed snapshot ids so re-acquisitions don't collide. */
  workflowRunId: string;
  /** When set, candidates whose link is known-dead are dropped BEFORE the agent
   *  sees them (and never recorded/persisted), so it never re-transfers a dead
   *  resource (#15). A failing read fails the search: it never fails open. */
  deadLinkStore?: DeadLinkStore;
  /** The work's rejected resources (user said "not this one"), re-read on every search
   *  so a rejection made earlier in THIS run applies at once. Matching candidates are
   *  dropped like dead links. A failing read filters nothing — unless `strict` (a user
   *  replace run), where it fails the search instead. */
  rejectedResources?: {
    list: () => Promise<Array<{ linkKey: string | null; label: string; sizeBytes: number | null }>>;
    strict?: boolean;
  };
  /** resourceLinkKey → the note for that link. Absent = no history this run. */
  linkHistory?: ReadonlyMap<string, string>;
  /** Batch 5: the work's subscription strategy. Candidates the policy rejects are
   *  dropped exactly like dead links and user rejections — BEFORE the agent sees them,
   *  so it never has to be told to ignore them. Absent = no policy (everything passes).
   *
   *  A policy is NOT a hard guard the way the dead-link store is: it is a preference the
   *  user configured, and an unparseable episode filter already excludes everything (see
   *  subscription-policy.ts). A throwing filter therefore fails the search rather than
   *  silently passing everything through.
   *
   *  The shape is `PolicyResource` verbatim — NOT `{ title, episodeCode }`, which looks
   *  close enough to forward and is not: `matchPolicy` reads `name`, so a `title`-shaped
   *  argument makes it read `undefined` and throw, and a pre-warm error is swallowed by
   *  design, so the whole policy filter silently stops filtering. Matching the domain
   *  type exactly is what lets the compiler catch that. */
  policyFilter?: { accept: (candidate: PolicyResource) => boolean; rejectReason?: (candidate: PolicyResource) => string | null; rank?: (candidate: PolicyResource) => number };
  /** Cheap-first LLM semantic prefilter (Jev): executed AFTER dead-link, user-rejection,
   *  and deterministic policy filtering so eliminated candidates never burn LLM tokens. */
  prefilter?: {
    filterSnapshot: (snapshot: ResourceSnapshot, keyword?: string) => Promise<ResourceSnapshot>;
  };
}

export class RealResourceProviderV2 implements ResourceProviderV2 {
  private readonly provider: ResourceProvider;
  private readonly registry: CandidateRegistry;
  private readonly workflowRunId: string;
  private readonly deadLinkStore: DeadLinkStore | undefined;
  private readonly rejectedResources: RealResourceProviderV2Options["rejectedResources"];
  private readonly linkHistory: ReadonlyMap<string, string> | undefined;
  private readonly policyFilter: RealResourceProviderV2Options["policyFilter"];
  private readonly prefilter: RealResourceProviderV2Options["prefilter"];
  private readonly observedSnapshots = new Map<string, ResourceSnapshot>();
  private readonly searchEvents: AuditEvent[] = [];

  auditTrail(): AuditEvent[] { return [...this.searchEvents]; }
  /** real snapshot id → `sN`. Content-addressed providers repeat a snapshot id
   *  across keywords; the same snapshot keeps the same alias. */
  private readonly snapshotAliases = new Map<string, string>();

  constructor(options: RealResourceProviderV2Options) {
    this.provider = options.provider;
    this.registry = options.registry;
    this.workflowRunId = options.workflowRunId;
    this.deadLinkStore = options.deadLinkStore;
    this.rejectedResources = options.rejectedResources;
    this.linkHistory = options.linkHistory;
    this.policyFilter = options.policyFilter;
    this.prefilter = options.prefilter;
  }

  /** The domain snapshots observed this run (deduped by id — content-addressed
   *  providers repeat ids across keywords), for the workflow to persist. */
  snapshots(): ResourceSnapshot[] {
    return [...this.observedSnapshots.values()];
  }

  private async searchSource(keyword: string): Promise<ResourceSnapshot> {
    try {
      return await this.provider.search({ keyword, workflowRunId: this.workflowRunId });
    } catch (error) {
      const authError = error instanceof PanSouAuthError ||
        (error instanceof Error && error.message.startsWith(AUTH_ERROR_PREFIX));
      this.searchEvents.push({
        type: "search_source_failed",
        message: "搜索源未返回快照",
        data: authError ? { source: "PanSou", status: "auth_error" } : { status: classifySourceFailure(error) },
      });
      throw error;
    }
  }

  private async applyPrefilterStage(
    snapshot: ResourceSnapshot,
    kept: ResourceSnapshot["candidates"],
    keyword: string,
  ): Promise<{ kept: ResourceSnapshot["candidates"]; prefilter: ResourceSnapshot["prefilter"] }> {
    if (this.prefilter && kept.length > 0) {
      const prefiltered = await this.prefilter.filterSnapshot({ ...snapshot, candidates: kept }, keyword);
      return { kept: prefiltered.candidates, prefilter: prefiltered.prefilter };
    }
    return { kept, prefilter: snapshot.prefilter };
  }

  private filterCandidatesDeterministically(
    candidates: ResourceSnapshot["candidates"],
    deadKeys: ReadonlySet<string>,
    rejected: ReadonlyArray<{ linkKey: string | null; label: string; sizeBytes: number | null }>,
    rejectedKeys: ReadonlySet<string>,
  ): {
    kept: ResourceSnapshot["candidates"];
    deadDropped: number;
    rejectedDropped: number;
    policyDropped: number;
    policyReasons: Record<string, number>;
  } {
    let deadDropped = 0;
    let rejectedDropped = 0;
    let policyDropped = 0;
    const policyReasons: Record<string, number> = {};
    const kept = candidates.filter((candidate) => {
      const url = String(candidate.providerPayload?.["url"] ?? "");
      const identity = deadLinkKey(url);
      if (identity && deadKeys.has(identity.key)) {
        deadDropped++;
        return false;
      }
      const linkKey = resourceLinkKey(url);
      if (
        (linkKey !== null && rejectedKeys.has(linkKey)) ||
        rejected.some((r) => resourceFingerprintMatches(candidate.title, r))
      ) {
        rejectedDropped++;
        return false;
      }
      if (this.policyFilter !== undefined && !this.policyFilter.accept({ name: candidate.title, episodeCode: null })) {
        policyDropped++;
        countPolicyRejection(this.policyFilter, candidate.title, policyReasons);
        return false;
      }
      return true;
    });
    return { kept, deadDropped, rejectedDropped, policyDropped, policyReasons };
  }

  async search(keyword: string): Promise<ResourceSnapshotV2> {
    const snapshot = await this.searchSource(keyword);
    const deadKeys = this.deadLinkStore ? new Set(await this.deadLinkStore.listDeadLinkKeys()) : new Set<string>();
    const rejected = await this.readRejected();
    const rejectedKeys = new Set(rejected.map((r) => r.linkKey).filter((k): k is string => k !== null));
    const deterministic = this.filterCandidatesDeterministically(snapshot.candidates, deadKeys, rejected, rejectedKeys);
    const { deadDropped, rejectedDropped, policyDropped, policyReasons } = deterministic;
    // Cheap-First 漏斗：仅对确定性规则存活候选再调用 Jev LLM 精筛；归零时直接跳过 LLM（0 Token）。
    const prefilterStage = await this.applyPrefilterStage(snapshot, deterministic.kept, keyword);
    const kept = prefilterStage.kept;
    const effectivePrefilter = prefilterStage.prefilter;
    const filterSummary = { inputCount: snapshot.candidates.length, keptCount: kept.length,
      deadLinkDropped: deadDropped, userRejectedDropped: rejectedDropped, policyDropped, policyReasons };
    this.searchEvents.push(filterAuditEvent(snapshot, keyword, filterSummary));
    if (this.policyFilter?.rank) {
      kept.sort((a, b) =>
        this.policyFilter!.rank!({ name: a.title, episodeCode: null }) - this.policyFilter!.rank!({ name: b.title, episodeCode: null }) ||
        a.index - b.index,
      );
    }
    logFilterDrops(keyword, deadDropped, policyDropped, rejectedDropped);
    // Persist the UNION of every candidate ever observed under this snapshot id,
    // not just this call's filtered view: a candidate the agent already transferred
    // in an earlier search must stay in the persisted snapshot even if a later
    // rejection or dead-link filters it out of what the agent sees NOW — otherwise
    // persist throws "Transfer attempt … referenced an unknown candidate"
    // (validateWorkflowRunSnapshot in repository.ts). Invariant: every candidate the
    // agent could ever have transferred appears in some persisted snapshot.
    const prior = this.observedSnapshots.get(snapshot.id);
    const merged = prior
      ? [...new Map([...prior.candidates, ...kept].map((c) => [c.id, c])).values()].sort((a, b) => a.index - b.index)
      : kept;
    this.observedSnapshots.set(snapshot.id, {
      ...snapshot,
      ...(effectivePrefilter ? { prefilter: effectivePrefilter } : {}),
      candidates: merged,
    });
    let snapshotAlias = this.snapshotAliases.get(snapshot.id);
    if (snapshotAlias === undefined) {
      snapshotAlias = `s${this.snapshotAliases.size + 1}`;
      this.snapshotAliases.set(snapshot.id, snapshotAlias);
    }
    // Numbered by position in the provider's own list, so a candidate keeps its
    // alias when dead-link filtering removes a neighbour.
    const aliasOf = new Map(snapshot.candidates.map((candidate, index) => [candidate.id, `${snapshotAlias}-${index + 1}`]));
    const keptIds = new Set(kept.map((candidate) => candidate.id));
    for (const candidate of kept) {
      this.registry.record(candidate, aliasOf.get(candidate.id));
    }
    return {
      id: snapshotAlias,
      keyword: snapshot.keyword,
      filterSummary,
      candidates: kept.map((candidate) => {
        const postedAt = postedAtFromDatetime(candidate.providerPayload?.["datetime"]);
        const rawUrl = candidate.providerPayload?.["url"];
        const linkKey = typeof rawUrl === "string" ? resourceLinkKey(rawUrl) : null;
        const linkHistory = linkKey ? this.linkHistory?.get(linkKey) : undefined;
        return {
          id: aliasOf.get(candidate.id)!,
          title: candidate.title,
          ...(postedAt ? { postedAt } : {}),
          ...(linkHistory ? { linkHistory } : {}),
        };
      }),
      // 源健康态必须穿过这个边界。它在这里被丢掉过一次,后果是 6 天里源挂着,
      // agent 只看到空候选、照常 reportNoCoverage,用户看到「暂未找到可用资源」。
      ...(snapshot.sourceHealth ? { sourceHealth: snapshot.sourceHealth } : {}),
      // Same boundary that once dropped sourceHealth for 6 days — carry the scores
      // through explicitly; without this the ⚠ 相关度存疑 flag can never reach the agent.
      ...(effectivePrefilter?.status === "applied"
        ? {
            prefilterScores: Object.fromEntries(
              Object.entries(effectivePrefilter.scores).flatMap(([id, score]) => {
                if (!keptIds.has(id)) return [];
                const alias = aliasOf.get(id);
                return alias === undefined ? [] : [[alias, score]];
              }),
            ),
            // Adult-content drops count too: an all-porn result must still read as
            // "the system removed some", never as an empty search.
            prefilterDropped: effectivePrefilter.dropped.length + (effectivePrefilter.nsfwDropped?.length ?? 0),
          }
        : {}),
    };
  }

  private async readRejected(): Promise<Array<{ linkKey: string | null; label: string; sizeBytes: number | null }>> {
    if (!this.rejectedResources) return [];
    // A user replace run reads strictly: showing what the user rejected is worse than a
    // failed search (the agent sees the error and can search again).
    if (this.rejectedResources.strict) return this.rejectedResources.list();
    try {
      return await this.rejectedResources.list();
    } catch (error) {
      console.log(`[user-message] rejected list read failed (not filtering): ${truncateErrorMessage(error)}`);
      return [];
    }
  }
}

/** YYYY-MM-DD when `datetime` is a real calendar date. PanSou sends
 *  `0001-01-01T00:00:00Z` for unknown, and a year before 2000 is not a post date. */
function postedAtFromDatetime(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(value.trim());
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000) return undefined;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return `${match[1]}-${match[2]}-${match[3]}`;
}

/** Caps a read-failure message logged in the hot search path — some providers'
 *  errors carry huge payloads (stack traces, full response bodies). */
function truncateErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 160 ? `${message.slice(0, 160)}…` : message;
}
