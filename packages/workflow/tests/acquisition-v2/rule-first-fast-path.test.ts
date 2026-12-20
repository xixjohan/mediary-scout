import { describe, expect, it, vi } from "vitest";
import {
  evaluateFastPathEligibility,
  resolveAcquisitionExecutionMode,
  tryRuleFirstFastPath,
} from "../../src/acquisition-v2/rule-first-fast-path.js";
import { explainCandidateScore } from "../../src/acquisition-v2/deterministic-selector.js";
import type { ResourceSnapshotV2 } from "../../src/acquisition-v2/fake-provider.js";
import type { TaskSandbox } from "../../src/acquisition-v2/sandbox.js";

function makeSnapshot(candidates: ResourceSnapshotV2["candidates"]): ResourceSnapshotV2 {
  return {
    id: "snap_1",
    keyword: "星际穿越",
    candidates,
    totalReturned: candidates.length,
  } as ResourceSnapshotV2;
}

describe("resolveAcquisitionExecutionMode", () => {
  it("defaults to rule-first when unset", () => {
    expect(resolveAcquisitionExecutionMode(undefined, {})).toBe("rule-first");
  });

  it("respects MEDIA_TRACK_ACQUISITION_MODE=agent-first kill-switch", () => {
    expect(resolveAcquisitionExecutionMode(undefined, { MEDIA_TRACK_ACQUISITION_MODE: "agent-first" })).toBe("agent-first");
    expect(resolveAcquisitionExecutionMode("rule-first", { MEDIA_TRACK_ACQUISITION_MODE: "agent-first" })).toBe("rule-first");
  });
});

describe("explainCandidateScore", () => {
  it("returns structured reasons and rejects poison/archive", () => {
    const good = explainCandidateScore(
      { id: "c1", title: "星际穿越 2014 2160p UHD 内嵌中字", seeders: 20, sizeBytes: 18 * 1024 ** 3 },
      "4K",
    );
    expect(good.score).toBeGreaterThanOrEqual(80);
    expect(good.matchedResolution).toBe("4k");
    expect(good.hasChineseSub).toBe(true);
    expect(good.rejectedReason).toBeUndefined();
    expect(good.reasons.length).toBeGreaterThan(0);

    const poison = explainCandidateScore(
      { id: "c2", title: "星际穿越 2160p 密码在压缩包内.rar" },
      "4K",
    );
    expect(poison.rejectedReason).toBe("poison_or_archive");
  });
});

describe("evaluateFastPathEligibility", () => {
  it("accepts high-confidence matching movie candidate", () => {
    const verdict = evaluateFastPathEligibility({
      snapshots: [
        makeSnapshot([
          { id: "c1", title: "Interstellar.2014.2160p.UHD.BluRay.中字" },
        ]),
      ],
      title: "星际穿越",
      aliases: ["Interstellar"],
      year: 2014,
      movie: true,
      qualityPreference: "4K",
    });
    expect(verdict.eligible).toBe(true);
    expect(verdict.candidateId).toBe("c1");
    expect(verdict.score).toBeGreaterThanOrEqual(50);
  });

  it("matches Traditional Chinese titles via opencc-js and rejects short fuzzy collisions", () => {
    const trad = evaluateFastPathEligibility({
      snapshots: [makeSnapshot([{ id: "c_tc", title: "[喵萌奶茶屋] 進擊的巨人 S01E01 1080p 簡日" }])],
      title: "进击的巨人",
      movie: false,
      qualityPreference: "1080p",
    });
    expect(trad.eligible).toBe(true);
    expect(trad.candidateId).toBe("c_tc");

    const typo = evaluateFastPathEligibility({
      snapshots: [makeSnapshot([{ id: "c_typo", title: "Interstelar 2014 2160p 中字" }])],
      title: "星际穿越",
      aliases: ["Interstellar"],
      year: 2014,
      movie: true,
      qualityPreference: "4K",
    });
    expect(typo.eligible).toBe(false); // full release string longer than alias → safe no-false-positive
  });

  it("rejects mismatched title or wrong movie year", () => {
    const wrongTitle = evaluateFastPathEligibility({
      snapshots: [makeSnapshot([{ id: "c1", title: "Totally.Different.Movie.2014.2160p" }])],
      title: "星际穿越",
      year: 2014,
      movie: true,
    });
    expect(wrongTitle.eligible).toBe(false);
    expect(wrongTitle.skipReason).toBe("no_high_confidence_match");

    const wrongYear = evaluateFastPathEligibility({
      snapshots: [makeSnapshot([{ id: "c1", title: "星际穿越 2024 2160p" }])],
      title: "星际穿越",
      year: 2014,
      movie: true,
    });
    expect(wrongYear.eligible).toBe(false);
  });

  it("skips staging recovery and user replace requests", () => {
    const snap = [makeSnapshot([{ id: "c1", title: "星际穿越 2014 2160p 内嵌中字" }])];
    expect(
      evaluateFastPathEligibility({ snapshots: snap, title: "星际穿越", movie: true, stagingRecovery: true }).skipReason,
    ).toBe("staging_recovery");
    expect(
      evaluateFastPathEligibility({ snapshots: snap, title: "星际穿越", movie: true, hasUserRequest: true }).skipReason,
    ).toBe("user_request_replace");
  });
});

describe("tryRuleFirstFastPath", () => {
  it("transfers, organizes, finishes in 1 step with zero LLM calls when coverage is met", async () => {
    const transferCandidate = vi.fn(async () => ({ ok: true, materializedFiles: [{ id: "f1", path: "Interstellar.2014.mkv", isVideo: true }] }));
    const inspectStaging = vi.fn(async () => [{ id: "f1", path: "Interstellar.2014.2160p.mkv", isVideo: true }]);
    const flattenMovie = vi.fn(async () => ({ ok: true }));
    const markObtained = vi.fn(async () => ({ ok: true }));
    const finish = vi.fn(async () => ({ coverageMet: true, obtained: ["MOVIE"], missing: [], subtitleFallback: false }));

    const sandbox = {
      getObservedSnapshots: () => [
        makeSnapshot([{ id: "c_bad", title: "星际穿越 2014 预告片 Trailer 1080p" }, { id: "c_good", title: "星际穿越 2014 2160p 内嵌中字" }]),
      ],
      transferCandidate,
      inspectStaging,
      flattenMovie,
      markObtained,
      finish,
    } as unknown as TaskSandbox;

    const result = await tryRuleFirstFastPath({
      sandbox,
      title: "星际穿越",
      year: 2014,
      movie: true,
      qualityPreference: "4K",
    });

    expect(result).not.toBeNull();
    expect(result?.fastPath).toBe(true);
    expect(result?.steps).toBe(1);
    expect(result?.stopReason).toBe("coverage_met");
    expect(transferCandidate).toHaveBeenCalledWith({ snapshotId: "snap_1", candidateId: "c_good" });
  });
});
