import { describe, expect, it } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import {
  pickAmbiguousCandidate,
  suggestAlternateKeywords,
} from "../../src/acquisition-v2/structured-escalation.js";

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

function jsonModel(payload: unknown) {
  return new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [{ type: "text" as const, text: JSON.stringify(payload) }],
      finishReason: { unified: "stop" as const, raw: "stop" as const },
      usage: USAGE,
      warnings: [],
    }),
  });
}

describe("structured-escalation", () => {
  it("suggestAlternateKeywords deduplicates already-tried keywords and caps at 3", async () => {
    const model = jsonModel({
      keywords: ["星际穿越", "Interstellar", "星際效應", "Extra1", "Extra2"],
      reason: "尝试英文原名与繁体译名",
    });
    const res = await suggestAlternateKeywords({
      model,
      title: "星际穿越",
      movie: true,
      previousKeywords: ["星际穿越"],
    });
    expect(res.keywords).toEqual(["Interstellar", "星際效應", "Extra1"]);
  });

  it("pickAmbiguousCandidate accepts valid id and rejects hallucinated id", async () => {
    const okModel = jsonModel({
      selectedCandidateId: "c2",
      confidence: "high",
      reason: "片名年份与分辨率最匹配",
    });
    const ok = await pickAmbiguousCandidate({
      model: okModel,
      title: "星际穿越",
      year: 2014,
      movie: true,
      candidates: [
        { id: "c1", title: "星际 2014 720p", score: 20, reasons: ["720p:+20"] },
        { id: "c2", title: "Interstellar 2014 2160p 中字", score: 75, reasons: ["4k:+60", "zh_sub:+15"] },
      ],
    });
    expect(ok.selectedCandidateId).toBe("c2");
    expect(ok.confidence).toBe("high");

    const badModel = jsonModel({
      selectedCandidateId: "hallucinated_999",
      confidence: "high",
      reason: "fake",
    });
    const rejected = await pickAmbiguousCandidate({
      model: badModel,
      title: "星际穿越",
      movie: true,
      candidates: [{ id: "c1", title: "星际穿越 2014 1080p", score: 60, reasons: [] }],
    });
    expect(rejected.selectedCandidateId).toBeNull();
    expect(rejected.reason).toBe("hallucinated_candidate_id");
  });
});
