import { describe, expect, it } from "vitest";
import type { MediaTitle } from "../../src/domain.js";
import { buildTitleSearchKeywords, titleSearchKeywordStrings } from "../../src/providers/title-search-keywords.js";
import { normalizeSearchKeyword } from "../../src/providers/planning-search-gate.js";

/**
 * 阶梯顺序是设计的一部分：先本地化标题（最具体），再原名/别名，year 附在裸标题后
 * 因为它是对付翻拍/续集同名最有效的单一消歧因子。
 *
 * 去重必须走 agent 搜索闸门同一个 normalizeSearchKeyword——否则 "孤独摇滚" 与
 * "孤独摇滚 " 会各自花掉一次真实搜索额度。
 */

function title(overrides: Partial<MediaTitle> = {}): MediaTitle {
  return {
    id: "t1",
    tmdbId: 1,
    type: "tv",
    title: "孤独摇滚",
    originalTitle: "Bocchi the Rock!",
    year: 2022,
    aliases: [],
    ...overrides,
  };
}

describe("buildTitleSearchKeywords — 阶梯顺序", () => {
  it("裸标题 → 标题+年份 → 原名 → 别名", () => {
    const ladder = buildTitleSearchKeywords(title({ aliases: ["孤独摇滚！"] }));
    expect(ladder.map((entry) => entry.origin)).toEqual([
      "title",
      "title+year",
      "originalTitle",
      "alias",
    ]);
    expect(ladder.map((entry) => entry.keyword)).toEqual([
      "孤独摇滚",
      "孤独摇滚 2022",
      "Bocchi the Rock!",
      "孤独摇滚！",
    ]);
  });

  it("年份为 0/缺失时不造 title+year（不是所有标题都有年份）", () => {
    const ladder = buildTitleSearchKeywords(title({ year: 0 }));
    expect(ladder.map((e) => e.origin)).toEqual(["title", "originalTitle"]);
  });

  it("原名与标题相同时不重复（归一化后去重）", () => {
    const ladder = buildTitleSearchKeywords(title({ originalTitle: "孤独摇滚" }));
    expect(ladder.map((e) => e.origin)).toEqual(["title", "title+year"]);
  });

  it("电影优先 title+year，且带标点标题清洗后不重复占槽", () => {
    const movie = title({
      type: "movie",
      title: "蝙蝠侠：黑暗骑士",
      originalTitle: "The Dark Knight",
      year: 2008,
      aliases: ["TDK"],
    });
    const ladder = buildTitleSearchKeywords(movie);
    expect(ladder.map((e) => e.origin)).toEqual(["title+year", "title", "originalTitle", "alias"]);
    expect(ladder[0]?.keyword).toBe("蝙蝠侠 黑暗骑士 2008");
    expect(ladder[1]?.keyword).toBe("蝙蝠侠 黑暗骑士");
  });
});

describe("buildTitleSearchKeywords — 去重与上限", () => {
  it("空白/大小写差异视为同一个关键词", () => {
    // 别名只差大小写与首尾空白 → 归一化后与原名同一个，必须被去重掉。
    // 注意 "Bocchi the Rock!" 与 "bocchi the ROCK" 差一个感叹号，那是**不同**
    // 关键词，不算重复——这条用例特意用真正的同形变体。
    const ladder = buildTitleSearchKeywords(
      title({ originalTitle: "Bocchi the Rock!", aliases: ["  BOCCHI THE ROCK!  "] }),
    );
    expect(ladder.map((e) => e.keyword)).toEqual(["孤独摇滚", "孤独摇滚 2022", "Bocchi the Rock!"]);
  });

  it("别名上限 4 条——每多一个关键词就是一次真实索引器搜索", () => {
    const ladder = buildTitleSearchKeywords(title({ aliases: ["a", "b", "c", "d", "e", "f"] }));
    expect(ladder).toHaveLength(4);
  });

  it("空别名/空原名被跳过", () => {
    const ladder = buildTitleSearchKeywords(title({ originalTitle: "  ", aliases: ["", "  "] }));
    expect(ladder.map((e) => e.origin)).toEqual(["title", "title+year"]);
  });

  it("去重口径与 agent 搜索闸门同一个 normalizeSearchKeyword", () => {
    const ladder = buildTitleSearchKeywords(title({ aliases: ["孤独摇滚 "] }));
    const normalized = ladder.map((e) => normalizeSearchKeyword(e.keyword));
    expect(new Set(normalized).size).toBe(normalized.length);
  });
});

describe("titleSearchKeywordStrings", () => {
  it("只给字符串，顺序不变", () => {
    expect(titleSearchKeywordStrings(title())).toEqual(["孤独摇滚", "孤独摇滚 2022", "Bocchi the Rock!"]);
  });
});

describe("buildTitleSearchKeywords — 策略模式扩展（自定义关键词与单季单集）", () => {
  it("用户自定义关键词置顶于阶梯第一优先级", () => {
    const ladder = buildTitleSearchKeywords(title(), { customKeyword: "孤独摇滚 喵萌奶茶屋 1080p" });
    expect(ladder[0]).toEqual({
      keyword: "孤独摇滚 喵萌奶茶屋 1080p",
      origin: "custom",
    });
    expect(ladder.map((e) => e.keyword)).toContain("孤独摇滚");
  });

  it("单季单集精准检索生成 S01E05 等关键词", () => {
    const ladder = buildTitleSearchKeywords(title(), { seasonNumber: 1, episodeNumber: 5 });
    expect(ladder.map((e) => e.origin)).toContain("episode");
    expect(ladder.map((e) => e.keyword)).toContain("孤独摇滚 S01E05");
  });

  it("多条自定义关键词（如策略层配置）按序优先排入", () => {
    const ladder = buildTitleSearchKeywords(title(), {
      customKeywords: ["孤独摇滚 内嵌中字", "孤独摇滚 4K"],
    });
    expect(ladder[0]?.keyword).toBe("孤独摇滚 内嵌中字");
    expect(ladder[1]?.keyword).toBe("孤独摇滚 4K");
  });

  it("同时指定季和集时，上限 4 条内仍为 originalTitle 或 alias 保留至少 1 个席位", () => {
    const ladder = buildTitleSearchKeywords(title(), { seasonNumber: 1, episodeNumber: 5 });
    expect(ladder).toHaveLength(4);
    expect(ladder.some((e) => e.origin === "episode")).toBe(true);
    expect(ladder.some((e) => e.origin === "originalTitle" || e.origin === "alias")).toBe(true);
    expect(ladder.map((e) => e.keyword)).toContain("Bocchi the Rock!");
  });
});
