import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StorageExecutor } from "../domain/ports.js";
import type { VerifiedFile } from "../domain/domain.js";
import { StrmScanner } from "./strm-scanner.js";
import type { StrmTask } from "./strm-types.js";

describe("strm-scanner", () => {
  const dirs: string[] = [];
  const makeTempDir = () => {
    const dir = path.join(process.cwd(), "data", `strm-scanner-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    fs.mkdirSync(dir, { recursive: true });
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {}
    }
  });

  const makeMockStorage = (files: VerifiedFile[]): StorageExecutor => ({
    listVideoFiles: async () => files,
    listUnparsedVideoFiles: async () => [],
    renameFile: async () => {},
    transfer: async () => { throw new Error("not implemented"); },
    flattenDirectory: async () => ({ moved: [], removed: [] }),
    deleteFiles: async () => ({ deleted: [] }),
    removeDirectory: async () => ({ removed: true }),
    listTree: async () =>
      files.map((f) => ({
        providerFileId: f.providerFileId,
        path: f.relativePath ?? f.name,
        sizeBytes: f.sizeBytes,
      })),
    listSubdirectories: async () => [],
    listChildDirectories: async () => [],
    createDirectory: async () => "dir_1",
    moveFiles: async () => ({ moved: [] }),
  });

  const baseTask = (outputDir: string, mode: StrmTask["scanMode"] = "incremental_missing"): StrmTask => ({
    id: "task_1",
    accountId: "acct_1",
    name: "Test Scan",
    storageId: "cs_115",
    remoteFolderId: "remote_root",
    remotePath: "/Media/Movies",
    localOutputDir: outputDir,
    scanIntervalMinutes: 360,
    scanMode: mode,
    extensions: "mp4;mkv",
    minFileSizeMb: 10,
    excludeKeywords: "sample",
    scheduleMode: "interval",
    status: "idle",
    lastScanAt: null,
    lastScanStatus: null,
    lastErrorMessage: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  it("filters out disallowed extensions, small files and excluded keywords", async () => {
    const outDir = makeTempDir();
    const remoteFiles: VerifiedFile[] = [
      { id: "f1", name: "Movie.1080p.mp4", sizeBytes: 100 * 1024 * 1024, storageDirectoryId: "r1", episodeCode: null, providerFileId: "f1" },
      { id: "f2", name: "Sample.mp4", sizeBytes: 20 * 1024 * 1024, storageDirectoryId: "r1", episodeCode: null, providerFileId: "f2" }, // excluded
      { id: "f3", name: "Tiny.mkv", sizeBytes: 1024, storageDirectoryId: "r1", episodeCode: null, providerFileId: "f3" }, // < 10MB
      { id: "f4", name: "Text.txt", sizeBytes: 50 * 1024 * 1024, storageDirectoryId: "r1", episodeCode: null, providerFileId: "f4" }, // not video
    ];

    const scanner = new StrmScanner();
    const result = await scanner.runScan({
      task: baseTask(path.relative(process.cwd(), outDir).replace(/\\/g, "/"), "incremental_missing"),
      storage: makeMockStorage(remoteFiles),
      baseUrl: "http://localhost:3000",
    });

    expect(result.scannedCount).toBe(1);
    expect(result.generatedCount).toBe(1);
    expect(fs.existsSync(path.join(outDir, "Movie.1080p.strm"))).toBe(true);
  });

  it("triggers empty cloud protection guard when remote has 0 files but local has files", async () => {
    const outDir = makeTempDir();
    // Create an existing local strm file
    fs.writeFileSync(path.join(outDir, "ExistingMovie.strm"), "http://localhost:3000/api/strm/play/1\n");

    const scanner = new StrmScanner();
    const result = await scanner.runScan({
      task: baseTask(path.relative(process.cwd(), outDir).replace(/\\/g, "/"), "full_sync"),
      storage: makeMockStorage([]), // Remote empty
      baseUrl: "http://localhost:3000",
    });

    expect(result.protected).toBe(true);
    expect(result.removedCount).toBe(0);
    expect(fs.existsSync(path.join(outDir, "ExistingMovie.strm"))).toBe(true); // NOT deleted!
  });

  it("cleans up orphans in full_sync mode when remote is not empty", async () => {
    const outDir = makeTempDir();
    fs.writeFileSync(path.join(outDir, "OldDeletedMovie.strm"), "http://localhost:3000/api/old\n");

    const remoteFiles: VerifiedFile[] = [
      { id: "f1", name: "ActiveMovie.mkv", sizeBytes: 50 * 1024 * 1024, storageDirectoryId: "r1", episodeCode: null, providerFileId: "f1" },
    ];

    const scanner = new StrmScanner();
    const result = await scanner.runScan({
      task: baseTask(path.relative(process.cwd(), outDir).replace(/\\/g, "/"), "full_sync"),
      storage: makeMockStorage(remoteFiles),
      baseUrl: "http://localhost:3000",
    });

    expect(result.generatedCount).toBe(1);
    expect(result.removedCount).toBe(1);
    expect(fs.existsSync(path.join(outDir, "OldDeletedMovie.strm"))).toBe(false); // Deleted
    expect(fs.existsSync(path.join(outDir, "ActiveMovie.strm"))).toBe(true);
  });

  it("does NOT fall back to listVideoFiles when listTree fails (prevents wiping nested .strm)", async () => {
    const outDir = makeTempDir();
    const nestedDir = path.join(outDir, "Show", "Season 01");
    fs.mkdirSync(nestedDir, { recursive: true });
    const nestedStrm = path.join(nestedDir, "Show - S01E01.strm");
    fs.writeFileSync(nestedStrm, "http://localhost:3000/api/strm/play/task_1/f1\n");

    const storage = makeMockStorage([
      { id: "f1", name: "Flat.mp4", sizeBytes: 50 * 1024 * 1024, storageDirectoryId: "r1", episodeCode: null, providerFileId: "f1" },
    ]);
    storage.listTree = async () => {
      throw new Error("listTree network glitch");
    };

    const scanner = new StrmScanner();
    const result = await scanner.runScan({
      task: baseTask(path.relative(process.cwd(), outDir).replace(/\\/g, "/"), "full_sync"),
      storage,
      baseUrl: "http://localhost:3000",
    });

    expect(result.traversalError).toContain("listTree network glitch");
    expect(result.removedCount).toBe(0);
    expect(fs.existsSync(nestedStrm)).toBe(true);
  });

  it("skips redundant listVideoFiles when listTree succeeds with empty array", async () => {
    const outDir = makeTempDir();
    let listVideoCalls = 0;
    const storage = makeMockStorage([]);
    storage.listVideoFiles = async () => {
      listVideoCalls += 1;
      return [{ id: "f1", name: "ShouldNotUse.mp4", sizeBytes: 50 * 1024 * 1024, storageDirectoryId: "r1", episodeCode: null, providerFileId: "f1" }];
    };

    const scanner = new StrmScanner();
    const result = await scanner.runScan({
      task: baseTask(path.relative(process.cwd(), outDir).replace(/\\/g, "/"), "incremental_missing"),
      storage,
      baseUrl: "http://localhost:3000",
    });

    expect(listVideoCalls).toBe(0);
    expect(result.scannedCount).toBe(0);
  });

  it("handles invalid excludeKeywords regex gracefully without crashing", async () => {
    const outDir = makeTempDir();
    const remoteFiles: VerifiedFile[] = [
      { id: "f1", name: "Movie.mp4", sizeBytes: 50 * 1024 * 1024, storageDirectoryId: "r1", episodeCode: null, providerFileId: "f1" },
      { id: "f2", name: "Bad[Bracket.mp4", sizeBytes: 50 * 1024 * 1024, storageDirectoryId: "r1", episodeCode: null, providerFileId: "f2" },
    ];
    const task = baseTask(path.relative(process.cwd(), outDir).replace(/\\/g, "/"), "incremental_missing");
    task.excludeKeywords = "[unclosed";

    const result = await new StrmScanner().runScan({
      task,
      storage: makeMockStorage(remoteFiles),
      baseUrl: "http://localhost:3000",
    });

    expect(result.scannedCount).toBe(2);
    expect(result.generatedCount).toBe(2);
  });

  it("disambiguates multi-version episodes in the same season instead of overwriting", async () => {
    const outDir = makeTempDir();
    const remoteFiles: VerifiedFile[] = [
      {
        id: "f_4k",
        name: "Frieren.S01E01.2160p.WEB-DL.mkv",
        sizeBytes: 4000 * 1024 * 1024,
        storageDirectoryId: "r1",
        episodeCode: null,
        providerFileId: "f_4k",
        relativePath: "Frieren (2023)/Season 01/Frieren.S01E01.2160p.WEB-DL.mkv",
      },
      {
        id: "f_1080",
        name: "Frieren.S01E01.1080p.WEB-DL.mkv",
        sizeBytes: 1500 * 1024 * 1024,
        storageDirectoryId: "r1",
        episodeCode: null,
        providerFileId: "f_1080",
        relativePath: "Frieren (2023)/Season 01/Frieren.S01E01.1080p.WEB-DL.mkv",
      },
    ];

    const result = await new StrmScanner().runScan({
      task: baseTask(path.relative(process.cwd(), outDir).replace(/\\/g, "/"), "full_sync"),
      storage: makeMockStorage(remoteFiles),
      baseUrl: "http://localhost:3000",
    });

    expect(result.scannedCount).toBe(2);
    expect(result.generatedCount).toBe(2);
    const seasonFiles = fs.readdirSync(path.join(outDir, "Frieren (2023)", "Season 01")).sort();
    expect(seasonFiles).toHaveLength(2);
    expect(seasonFiles.some((n) => n.includes("2160p"))).toBe(true);
    expect(seasonFiles.some((n) => n.includes("1080p"))).toBe(true);
  });
});
