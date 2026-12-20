import { describe, expect, it } from "vitest";
import {
  TitleParseChain,
  parseTitleWithChain,
  CanonicalTmdbTagStrategy,
  StandardTitleYearFolderStrategy,
  ReleaseGroupFilenameStrategy,
  AnimeFansubPatternStrategy,
} from "../../src/domain/title-parse-chain.js";

describe("TitleParseChain & Parsing Strategies", () => {
  it("CanonicalTmdbTagStrategy parses folder with {tmdb-N} with 100% confidence", () => {
    const res = parseTitleWithChain({
      folderName: "奥本海默 (2023) {tmdb-872585}",
    });
    expect(res).not.toBeNull();
    expect(res?.tmdbId).toBe(872585);
    expect(res?.year).toBe(2023);
    expect(res?.title).toBe("奥本海默");
    expect(res?.confidence).toBe(100);
    expect(res?.strategyUsed).toBe("CanonicalTmdbTagStrategy");
  });

  it("CanonicalTmdbTagStrategy handles title without year but with tmdb id", () => {
    const res = parseTitleWithChain({
      folderName: "Breaking Bad {tmdb-1396}",
    });
    expect(res?.tmdbId).toBe(1396);
    expect(res?.title).toBe("Breaking Bad");
    expect(res?.year).toBeUndefined();
    expect(res?.confidence).toBe(100);
  });

  it("StandardTitleYearFolderStrategy parses paren format 'Title (Year)'", () => {
    const res = parseTitleWithChain({
      folderName: "肖申克的救赎 (1994)",
    });
    expect(res).not.toBeNull();
    expect(res?.title).toBe("肖申克的救赎");
    expect(res?.year).toBe(1994);
    expect(res?.confidence).toBe(90);
    expect(res?.strategyUsed).toBe("StandardTitleYearFolderStrategy");
  });

  it("StandardTitleYearFolderStrategy parses dot format 'Inception.2010'", () => {
    const res = parseTitleWithChain({
      folderName: "Inception.2010",
    });
    expect(res).not.toBeNull();
    expect(res?.title).toBe("Inception");
    expect(res?.year).toBe(2010);
    expect(res?.confidence).toBe(85);
  });

  it("ReleaseGroupFilenameStrategy cleans complex release names and extracts season", () => {
    const res = parseTitleWithChain({
      folderName: "Breaking.Bad.S01.2160p.WEB-DL.H265.AAC-HDCTV",
    });
    expect(res).not.toBeNull();
    expect(res?.title).toBe("Breaking Bad");
    expect(res?.seasonNumber).toBe(1);
    expect(res?.confidence).toBe(75);
    expect(res?.strategyUsed).toBe("ReleaseGroupFilenameStrategy");
  });

  it("ReleaseGroupFilenameStrategy cleans movie release name with year", () => {
    const res = parseTitleWithChain({
      folderName: "Dune.Part.Two.2024.UHD.BluRay.2160p.TrueHD.Atmos.7.1.DV.HEVC-FraMeSToR",
    });
    expect(res).not.toBeNull();
    expect(res?.title).toBe("Dune Part Two");
    expect(res?.year).toBe(2024);
    expect(res?.confidence).toBe(85);
  });

  it("AnimeFansubPatternStrategy cleans anime fansub bracket names", () => {
    const res = parseTitleWithChain({
      folderName: "[ANi] 葬送的芙莉莲 - 01 [1080P][Bilibili][WEB-DL][AAC AVC][CHT CHS].mp4",
    });
    expect(res).not.toBeNull();
    expect(res?.title).toBe("葬送的芙莉莲");
    expect(res?.confidence).toBe(70);
    expect(res?.strategyUsed).toBe("AnimeFansubPatternStrategy");
  });

  it("Chain prioritizes CanonicalTmdbTagStrategy over Standard and ReleaseGroup", () => {
    const res = parseTitleWithChain({
      folderName: "Three.Body.2023.2160p {tmdb-202345}",
    });
    expect(res?.strategyUsed).toBe("CanonicalTmdbTagStrategy");
    expect(res?.tmdbId).toBe(202345);
  });

  it("StandardTitleYearFolderStrategy picks 2017 instead of 2049 for Blade.Runner.2049.2017.1080p", () => {
    const res = parseTitleWithChain({
      folderName: "Blade.Runner.2049.2017.1080p",
    });
    expect(res).not.toBeNull();
    expect(res?.title).toBe("Blade Runner 2049");
    expect(res?.year).toBe(2017);
  });

  it("ReleaseGroupFilenameStrategy does not truncate PS5/CS2/Class01/Miss10 as season markers", () => {
    const strategy = new ReleaseGroupFilenameStrategy();
    expect(strategy.parse({ folderName: "PS5.Showcase.2024.1080p" })?.title).toBe("PS5 Showcase");
    expect(strategy.parse({ folderName: "CS2.Major.2024.1080p" })?.title).toBe("CS2 Major");
    expect(strategy.parse({ folderName: "Class01.2024.1080p" })?.title).toBe("Class01");
    expect(strategy.parse({ folderName: "Miss10.2024.1080p" })?.title).toBe("Miss10");
  });

  it("AnimeFansubPatternStrategy does not truncate hyphenated titles like 86-Eight-Six or Re-0", () => {
    const strategy = new AnimeFansubPatternStrategy();
    expect(strategy.parse({ folderName: "[ANi] 86-Eight-Six - 01 [1080P].mp4" })?.title).toBe("86 Eight Six");
    expect(strategy.parse({ folderName: "[Sub] Re-0 - 01 [1080P].mp4" })?.title).toBe("Re 0");
  });

  it("returns null for unparseable short garbage string", () => {
    const res = parseTitleWithChain({
      folderName: "a",
    });
    expect(res).toBeNull();
  });
});
