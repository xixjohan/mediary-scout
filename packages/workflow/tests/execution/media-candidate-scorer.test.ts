import { describe, expect, it } from "vitest";
import { scoreMediaCandidate } from "../../src/execution/media-candidate-scorer.js";

describe("scoreMediaCandidate (unified declarative scorer)", () => {
  it("rewards resolution, BluRay/WEB-DL source, and Chinese subtitle labels from PTN addHandler", () => {
    const r = scoreMediaCandidate({
      title: "Oppenheimer.2023.2160p.BluRay.x265.中字.mkv",
      qualityPreference: "4K",
      sizeBytes: 25 * 1024 ** 3,
      seeders: 15,
    });
    expect(r.rejectedReason).toBeUndefined();
    expect(r.parsed.resolution).toBe("2160p");
    expect(r.parsed.hasChineseSub).toBe(true);
    expect(r.score).toBeGreaterThanOrEqual(100);
    expect(r.breakdown.some((b) => b.rule === "zh_sub")).toBe(true);
    expect(r.breakdown.some((b) => b.rule === "src:BluRay")).toBe(true);
  });

  it("rejects password/archive/trailer items with explicit reason", () => {
    expect(scoreMediaCandidate({ title: "电影 2160p 解压密码见压缩包.rar" }).rejectedReason).toBe("poison_or_archive");
    expect(scoreMediaCandidate({ title: "电影 1080p 官方预告片 Trailer" }).rejectedReason).toBe("trailer_or_sample");
  });

  it("integrates pack arbitration penalty when only 1 of 12 episodes is missing", () => {
    const pack = scoreMediaCandidate({
      title: "Show S01 Complete 1080p BluRay",
      qualityPreference: "1080p",
      missingEpisodesCount: 1,
      totalEpisodesCount: 12,
    });
    const single = scoreMediaCandidate({
      title: "Show S01E11 1080p WEB-DL",
      qualityPreference: "1080p",
      missingEpisodesCount: 1,
      totalEpisodesCount: 12,
    });
    expect(single.score).toBeGreaterThan(pack.score);
  });
});
