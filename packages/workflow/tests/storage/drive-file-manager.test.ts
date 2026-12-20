import { describe, expect, it } from "vitest";
import {
  createDriveFileManager,
  FakeFileManagerAdapter,
  inferExtension,
  inferFileType,
  readPickCode,
  resolveCurrentDirectoryName,
  type DriveFileManagerOptions,
} from "../../src/storage/drive-file-manager.js";
import { DriveDirectoryCache } from "../../src/storage/drive-file-manager.js";

describe("drive-file-manager", () => {
  describe("file type inference", () => {
    it("identifies folders properly", () => {
      expect(inferFileType("SomeMovie", true)).toBe("folder");
      expect(inferFileType("subtitles", true)).toBe("folder");
    });

    it("identifies video file extensions", () => {
      expect(inferFileType("movie.mp4", false)).toBe("video");
      expect(inferFileType("show.S01E01.mkv", false)).toBe("video");
      expect(inferFileType("disc.iso", false)).toBe("video");
    });

    it("identifies subtitle extensions", () => {
      expect(inferFileType("track.srt", false)).toBe("subtitle");
      expect(inferFileType("sub.ass", false)).toBe("subtitle");
    });

    it("identifies audio, archive, and image extensions", () => {
      expect(inferFileType("song.mp3", false)).toBe("audio");
      expect(inferFileType("pack.7z", false)).toBe("archive");
      expect(inferFileType("poster.jpg", false)).toBe("image");
      expect(inferFileType("notes.txt", false)).toBe("file");
    });

    it("handles edge cases in extension inference", () => {
      expect(inferExtension("noextension")).toBe("");
      expect(inferExtension(".hidden")).toBe("");
      expect(inferExtension("movie.2024.1080p.MKV")).toBe(".mkv");
    });
  });

  describe("resolveCurrentDirectoryName", () => {
    const opts = {
      rootCid: "root_100",
      moviesCid: "movies_200",
      tvCid: "tv_300",
      animeCid: "anime_400",
    };

    it("resolves preset category directory names", () => {
      expect(resolveCurrentDirectoryName("movies_200", opts)).toBe("电影");
      expect(resolveCurrentDirectoryName("tv_300", opts)).toBe("剧集");
      expect(resolveCurrentDirectoryName("anime_400", opts)).toBe("动漫");
      expect(resolveCurrentDirectoryName("root_100", opts)).toBe("根目录");
      expect(resolveCurrentDirectoryName("0", opts)).toBe("根目录");
      expect(resolveCurrentDirectoryName("", opts)).toBe("根目录");
    });

    it("formats arbitrary directory ids", () => {
      expect(resolveCurrentDirectoryName("abc12345xyz", opts)).toBe("目录");
      expect(resolveCurrentDirectoryName("abc12345xyz", opts, "Season 01")).toBe("Season 01");
    });
  });

  describe("DriveDirectoryCache", () => {
    const opts: DriveFileManagerOptions = {
      storageId: "cs_quark_test",
      provider: "quark",
      rootCid: "root_0",
      moviesCid: "movies_1",
      tvCid: "tv_2",
      animeCid: "anime_3",
    };

    it("builds breadcrumbs recursively for nested children", () => {
      const cache = new DriveDirectoryCache(opts);
      cache.recordChildren("anime_3", [
        {
          id: "anime_folder_1",
          name: "桃源暗鬼 (2025)",
          isFolder: true,
          sizeBytes: 0,
          updatedAt: "",
          type: "folder",
          extension: "",
        },
      ]);
      cache.recordChildren("anime_folder_1", [
        {
          id: "season_folder_2",
          name: "Season 01",
          isFolder: true,
          sizeBytes: 0,
          updatedAt: "",
          type: "folder",
          extension: "",
        },
      ]);

      const crumbs = cache.buildBreadcrumbs("season_folder_2");
      expect(crumbs).toEqual([
        { id: "root_0", name: "根目录" },
        { id: "anime_3", name: "动漫" },
        { id: "anime_folder_1", name: "桃源暗鬼 (2025)" },
        { id: "season_folder_2", name: "Season 01" },
      ]);
    });

    it("falls back gracefully when parent is not yet in cache", () => {
      const cache = new DriveDirectoryCache(opts);
      const crumbs = cache.buildBreadcrumbs("unknown_folder_99", "未知分类");
      expect(crumbs).toEqual([
        { id: "root_0", name: "根目录" },
        { id: "unknown_folder_99", name: "未知分类" },
      ]);
    });

    it("updates parentId when a directory moves and supports invalidate()", () => {
      const cache = new DriveDirectoryCache(opts);
      cache.recordChildren("movies_1", [
        {
          id: "folder_x",
          name: "SharedName",
          isFolder: true,
          sizeBytes: 0,
          updatedAt: "",
          type: "folder",
          extension: "",
        },
      ]);
      expect(cache.getNode("folder_x")?.parentId).toBe("movies_1");

      // Same name, new parent -> parentId MUST be updated
      cache.recordChildren("tv_2", [
        {
          id: "folder_x",
          name: "SharedName",
          isFolder: true,
          sizeBytes: 0,
          updatedAt: "",
          type: "folder",
          extension: "",
        },
      ]);
      expect(cache.getNode("folder_x")?.parentId).toBe("tv_2");

      cache.invalidate("folder_x");
      expect(cache.getNode("folder_x")).toBeUndefined();

      cache.setNode("folder_y", { name: "Temp", parentId: "movies_1" });
      cache.invalidate();
      expect(cache.getNode("folder_y")).toBeUndefined();
      // Presets remain available after full invalidate
      expect(cache.getNode("root_0")?.name).toBe("根目录");
    });
  });

  describe("FakeFileManagerAdapter", () => {
    const opts: DriveFileManagerOptions = {
      storageId: "cs_test",
      provider: "quark",
      rootCid: "root_0",
      moviesCid: "movies_1",
      tvCid: "tv_2",
      animeCid: "anime_3",
    };

    it("initializes with root categories", async () => {
      const adapter = new FakeFileManagerAdapter(opts);
      const res = await adapter.listDirectory("root_0");

      expect(res.storageId).toBe("cs_test");
      expect(res.currentDirectoryId).toBe("root_0");
      expect(res.currentDirectoryName).toBe("根目录");
      expect(res.items.map((i) => i.name)).toEqual(["Anime", "Movies", "TV"]);
      expect(res.folderCount).toBe(3);
      expect(res.fileCount).toBe(0);
    });

    it("supports creating a folder and listing it", async () => {
      const adapter = new FakeFileManagerAdapter(opts);
      const created = await adapter.createFolder({ parentId: "movies_1", name: "Inception (2010)" });

      expect(created.name).toBe("Inception (2010)");
      expect(created.id).toBeTruthy();

      const list = await adapter.listDirectory("movies_1");
      expect(list.items.map((i) => i.name)).toContain("Inception (2010)");
    });

    it("supports renaming a folder or file", async () => {
      const adapter = new FakeFileManagerAdapter(opts);
      const created = await adapter.createFolder({ parentId: "movies_1", name: "Old Name" });
      await adapter.renameItem({ itemId: created.id, newName: "New Name", isFolder: true });

      const list = await adapter.listDirectory("movies_1");
      expect(list.items.find((i) => i.id === created.id)?.name).toBe("New Name");
    });

    it("supports moving items to a target directory", async () => {
      const adapter = new FakeFileManagerAdapter(opts);
      const created = await adapter.createFolder({ parentId: "movies_1", name: "Movie To Move" });

      const moved = await adapter.moveItems({
        items: [{ id: created.id, isFolder: true }],
        targetDirectoryId: "tv_2",
      });
      expect(moved.movedCount).toBe(1);

      const moviesList = await adapter.listDirectory("movies_1");
      expect(moviesList.items.find((i) => i.id === created.id)).toBeUndefined();

      const tvList = await adapter.listDirectory("tv_2");
      expect(tvList.items.find((i) => i.id === created.id)?.name).toBe("Movie To Move");
    });

    it("supports copying items to a target directory", async () => {
      const adapter = new FakeFileManagerAdapter(opts);
      const created = await adapter.createFolder({ parentId: "movies_1", name: "Source Item" });

      const copied = await adapter.copyItems({
        items: [{ id: created.id, isFolder: true }],
        targetDirectoryId: "tv_2",
      });
      expect(copied.copiedCount).toBe(1);

      // Original remains in movies_1
      const moviesList = await adapter.listDirectory("movies_1");
      expect(moviesList.items.find((i) => i.id === created.id)).toBeDefined();

      // Copy appears in tv_2
      const tvList = await adapter.listDirectory("tv_2");
      expect(tvList.items.find((i) => i.name === "Source Item_副本")).toBeDefined();
    });

    it("supports deleting items", async () => {
      const adapter = new FakeFileManagerAdapter(opts);
      const created = await adapter.createFolder({ parentId: "movies_1", name: "To Delete" });

      const del = await adapter.deleteItems([{ id: created.id, isFolder: true, name: "To Delete" }]);
      expect(del.deletedCount).toBe(1);

      const list = await adapter.listDirectory("movies_1");
      expect(list.items.find((i) => i.id === created.id)).toBeUndefined();
    });
  });

  describe("createDriveFileManager factory", () => {
    it("throws UNSUPPORTED_DRIVE_PROVIDER for unknown providers instead of returning FakeFileManagerAdapter", () => {
      const prev = process.env.MEDIA_TRACK_STORAGE_ADAPTER;
      try {
        delete process.env.MEDIA_TRACK_STORAGE_ADAPTER;
        expect(() =>
          createDriveFileManager({
            storageId: "cs_uc",
            provider: "uc" as any,
          }),
        ).toThrow("UNSUPPORTED_DRIVE_PROVIDER");
      } finally {
        if (prev === undefined) delete process.env.MEDIA_TRACK_STORAGE_ADAPTER;
        else process.env.MEDIA_TRACK_STORAGE_ADAPTER = prev;
      }
    });

    it("creates FakeFileManagerAdapter when MEDIA_TRACK_STORAGE_ADAPTER=fake", () => {
      const prev = process.env.MEDIA_TRACK_STORAGE_ADAPTER;
      try {
        process.env.MEDIA_TRACK_STORAGE_ADAPTER = "fake";
        const mgr = createDriveFileManager({
          storageId: "cs_1",
          provider: "quark",
        });
        expect(mgr).toBeInstanceOf(FakeFileManagerAdapter);
      } finally {
        process.env.MEDIA_TRACK_STORAGE_ADAPTER = prev;
      }
    });

    it("Pan115FileManagerAdapter correctly identifies files with fid even if fc is 0 or '0'", async () => {
      const { Pan115FileManagerAdapter } = await import("../../src/storage/drive-file-manager.js");
      const adapter = new Pan115FileManagerAdapter({
        storageId: "cs_115",
        provider: "pan115",
        cookie: "test_cookie",
      });
      // Mock listItemsWithBreadcrumbs on internal client
      (adapter as any).client.listItemsWithBreadcrumbs = async () => ({
        items: [
          { fid: "file_mp4_1", cid: "parent_dir", n: "episode01.mp4", s: 1048576, fc: "0" },
          { fid: "file_mkv_2", cid: "parent_dir", n: "episode02.mkv", s: 2048576, fc: 0 },
          { cid: "sub_dir_1", n: "Season 1", s: 0, fc: "0" },
        ],
        breadcrumbs: [{ cid: "parent_dir", name: "Staging" }],
      });

      const listing = await adapter.listDirectory("parent_dir");
      expect(listing.items).toHaveLength(3);

      const mp4Item = listing.items.find((i) => i.id === "file_mp4_1")!;
      expect(mp4Item).toBeDefined();
      expect(mp4Item.isFolder).toBe(false);
      expect(mp4Item.type).toBe("video");

      const mkvItem = listing.items.find((i) => i.id === "file_mkv_2")!;
      expect(mkvItem).toBeDefined();
      expect(mkvItem.isFolder).toBe(false);
      expect(mkvItem.type).toBe("video");

      const dirItem = listing.items.find((i) => i.id === "sub_dir_1")!;
      expect(dirItem).toBeDefined();
      expect(dirItem.isFolder).toBe(true);
      expect(dirItem.type).toBe("folder");
    });

    it("correctly identifies files when 115 returns cid without fid (e.g. offline transfer / staging items)", async () => {
      const { Pan115FileManagerAdapter } = await import("../../src/storage/drive-file-manager.js");
      const adapter = new Pan115FileManagerAdapter({
        storageId: "cs_115",
        provider: "pan115",
        cookie: "test_cookie",
      });
      (adapter as any).client.listItemsWithBreadcrumbs = async () => ({
        items: [
          // 115 异化返回：无 fid/file_id，但有 id, cid, 视频后缀以及 pick_code
          { id: "raw_12345", cid: "staging_dir_id", n: "DarkTorch_S01E01.mp4", s: 512000000, pc: "pick_abc" },
          // 无 fid，无 pick_code，但有 id, cid, 宣传 url 垃圾文件
          { id: "raw_promo", cid: "staging_dir_id", n: "download_from_pan.url", s: 120 },
          // 文件夹：明确为 ico="folder" 或 dir=1
          { id: "raw_season", cid: "staging_dir_id", n: "Season 01", ico: "folder", fc: 12 },
        ],
        breadcrumbs: [{ cid: "staging_dir_id", name: "staging-hex123" }],
      });

      const listing = await adapter.listDirectory("staging_dir_id");
      expect(listing.items).toHaveLength(3);

      const videoItem = listing.items.find((i) => i.name === "DarkTorch_S01E01.mp4")!;
      expect(videoItem).toBeDefined();
      expect(videoItem.isFolder).toBe(false);
      expect(videoItem.type).toBe("video");
      expect(videoItem.id).toBe("raw_12345");
      expect(videoItem.sizeBytes).toBe(512000000);

      const urlItem = listing.items.find((i) => i.name === "download_from_pan.url")!;
      expect(urlItem).toBeDefined();
      expect(urlItem.isFolder).toBe(false);

      const seasonFolder = listing.items.find((i) => i.name === "Season 01")!;
      expect(seasonFolder).toBeDefined();
      expect(seasonFolder.isFolder).toBe(true);
      expect(seasonFolder.type).toBe("folder");
    });
  });
});

describe("readPickCode（直链解析文件码透传）", () => {
  it("读取 115 的 pick_code 与兼容写法 pickcode", () => {
    expect(readPickCode({ pick_code: "abc123" })).toBe("abc123");
    expect(readPickCode({ pickcode: "def456" })).toBe("def456");
    expect(readPickCode({ pick_code: 987654321 })).toBe("987654321");
  });

  it("缺失或空白时返回 undefined，不写入空串", () => {
    expect(readPickCode({})).toBeUndefined();
    expect(readPickCode({ pick_code: "" })).toBeUndefined();
    expect(readPickCode({ pick_code: "   " })).toBeUndefined();
    expect(readPickCode({ pick_code: null })).toBeUndefined();
    expect(readPickCode(null)).toBeUndefined();
    expect(readPickCode("not-an-object")).toBeUndefined();
  });

  it("首尾空白被裁剪", () => {
    expect(readPickCode({ pick_code: "  xyz  " })).toBe("xyz");
  });
});
