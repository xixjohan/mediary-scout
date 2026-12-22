import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const gateScript = path.join(repoRoot, "tools/gates/check-playback-and-episode-index.mjs");
const scratchRoot = process.env.AO_SCRATCH_DIR || os.tmpdir();

const FIXTURE_FILES = [
  "package.json",
  "packages/workflow/src/library/library-scanner.ts",
  "packages/workflow/src/execution/play-target.ts",
  "scripts/repair-episode-index.mjs",
  "apps/web/lib/title-hub.ts",
  "apps/web/app/show/[tmdbId]/page.tsx",
  "apps/web/features/acquisition/components/season-row.tsx",
  "apps/web/app/api/show/play-target/route.ts",
];

function runGate(root) {
  return spawnSync(process.execPath, [gateScript], {
    cwd: repoRoot,
    env: { ...process.env, MEDIARY_GATE_ROOT: root },
    encoding: "utf8",
  });
}

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(scratchRoot, "playback-index-gate-"));
  for (const rel of FIXTURE_FILES) {
    const dst = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, rel), dst);
  }
  return dir;
}

function mutateFixture(dir, rel, transform) {
  const filePath = path.join(dir, rel);
  const before = fs.readFileSync(filePath, "utf8");
  const after = transform(before);
  assert.notEqual(after, before, `fixture mutation did not change ${rel}`);
  fs.writeFileSync(filePath, after, "utf8");
}

function assertInjectedViolation(rel, transform, expectedPattern) {
  const dir = makeFixture();
  try {
    mutateFixture(dir, rel, transform);
    const result = runGate(dir);
    assert.notEqual(result.status, 0, `gate should fail after injecting violation into ${rel}`);
    assert.match(result.stderr, /\[Playback & Episode Index Gate Violation\]/);
    assert.match(result.stderr, expectedPattern);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("check-playback-and-episode-index gate", () => {
  it("passes on the real repository and declares reuse of gate:deps / gate:limits", () => {
    const result = runGate(repoRoot);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\[Playback & Episode Index Gate\] 门禁质检通过/);
    assert.match(result.stdout, /gate:deps/);
    assert.match(result.stdout, /gate:limits/);
  });

  it("rejects silent ?? 1 fallback inside the series parser branch", () => {
    assertInjectedViolation(
      "packages/workflow/src/library/library-scanner.ts",
      (content) => content.replace("epNum = 0;", "epNum = identified.episodeNumber ?? 1;"),
      /静默回退|epNum = 0/,
    );
  });

  it("rejects parser drift when repair script stops using the shared confidence threshold", () => {
    assertInjectedViolation(
      "scripts/repair-episode-index.mjs",
      (content) => content.replaceAll("EPISODE_PARSE_CONFIDENCE_THRESHOLD", "LOCAL_REPAIR_THRESHOLD"),
      /EPISODE_PARSE_CONFIDENCE_THRESHOLD/,
    );
  });

  it("rejects removal of the play-target anti-mixed-episode filename guard", () => {
    assertInjectedViolation(
      "packages/workflow/src/execution/play-target.ts",
      (content) => content.replace("match.episodeNumber !== parsed.episodeNumber", "false"),
      /match\.episodeNumber|错播|混入/,
    );
  });

  it("rejects removal of untracked season playableEpisodes wiring in title-hub", () => {
    assertInjectedViolation(
      "apps/web/lib/title-hub.ts",
      (content) => content.replace("playableEpisodes: playableBySeason.get(seasonNumber) ?? [],", "playableEpisodes: [],"),
      /playableEpisodes/,
    );
  });

  it("rejects movie detail playback condition that drops libraryPlayable", () => {
    assertInjectedViolation(
      "apps/web/app/show/[tmdbId]/page.tsx",
      (content) => content.replace(" || view.libraryPlayable", ""),
      /libraryPlayable/,
    );
  });

  it("rejects missing untracked-season playback trigger wiring in season-row", () => {
    assertInjectedViolation(
      "apps/web/features/acquisition/components/season-row.tsx",
      (content) => content.replace("const playableEpisodes = season.playableEpisodes ?? [];", "const playableEpisodes: string[] = [];"),
      /playableEpisodes/,
    );
  });

  it("rejects loss of workspace storage scope in play-target route", () => {
    assertInjectedViolation(
      "apps/web/app/api/show/play-target/route.ts",
      (content) => content.replace("getActiveWorkspaceScope(query.storageId)", "getActiveWorkspaceScope()"),
      /storageId|工作区|scope/,
    );
  });
});
