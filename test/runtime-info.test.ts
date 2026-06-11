import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { createRuntimeInfoProvider } from "../src/runtime/info.js";

describe("runtime info", () => {
  it("keeps a stable workerStartedAt value", async () => {
    const provider = createRuntimeInfoProvider({
      now: () => new Date("2026-06-11T01:00:00.000Z"),
      git: async () => ({ gitCommit: "abc1234", gitBranch: "main", gitDirty: false }),
      distFiles: [],
    });

    const first = await provider.getRuntimeInfo();
    const second = await provider.getRuntimeInfo();

    expect(first.workerStartedAt).toBe("2026-06-11T01:00:00.000Z");
    expect(second.workerStartedAt).toBe("2026-06-11T01:00:00.000Z");
    expect(first.gitCommit).toBe("abc1234");
    expect(first.gitBranch).toBe("main");
    expect(first.gitDirty).toBe(false);
  });

  it("starts reading worker git info when the provider is created", async () => {
    let gitReads = 0;
    const provider = createRuntimeInfoProvider({
      now: () => new Date("2026-06-11T01:00:00.000Z"),
      git: async () => {
        gitReads += 1;
        return { gitCommit: "abc1234", gitBranch: "main", gitDirty: false };
      },
      distFiles: [],
    });

    expect(gitReads).toBe(1);
    await provider.getRuntimeInfo();
    await provider.getRuntimeInfo();
    expect(gitReads).toBe(1);
  });

  it("marks the worker stale when dist is newer than startup", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentmemory-runtime-"));
    try {
      const distFile = join(dir, "index.mjs");
      await writeFile(distFile, "export {};\n");
      const mtimeMs = (await stat(distFile)).mtimeMs;
      const provider = createRuntimeInfoProvider({
        now: () => new Date(mtimeMs - 1000),
        git: async () => ({ gitCommit: "abc1234", gitBranch: "main", gitDirty: false }),
        distFiles: [distFile],
      });

      const info = await provider.getRuntimeInfo();

      expect(info.latestDistMtime).toBeTruthy();
      expect(info.workerOlderThanDist).toBe(true);
      expect(info.updateAvailable).toBe(true);
      expect(info.updatePendingRestart).toBe(true);
      expect(info.nextActivation).toBe("next_open_or_manual_refresh");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not report update pending when only session data changes", async () => {
    const provider = createRuntimeInfoProvider({
      now: () => new Date("2026-06-11T01:00:00.000Z"),
      git: async () => ({ gitCommit: "abc1234", gitBranch: "main", gitDirty: false }),
      distFiles: [],
    });

    const before = await provider.getRuntimeInfo();
    const afterObservation = await provider.getRuntimeInfo();

    expect(before.workerOlderThanDist).toBe(false);
    expect(afterObservation.workerOlderThanDist).toBe(false);
    expect(afterObservation.updateAvailable).toBe(false);
    expect(afterObservation.updatePendingRestart).toBe(false);
    expect(afterObservation.nextActivation).toBe("next_open_or_manual_refresh");
  });

  it("falls back to null git fields when git is unavailable", async () => {
    const provider = createRuntimeInfoProvider({
      now: () => new Date("2026-06-11T01:00:00.000Z"),
      git: async () => {
        throw new Error("git unavailable");
      },
      distFiles: [],
    });

    const info = await provider.getRuntimeInfo();

    expect(info.gitCommit).toBeNull();
    expect(info.gitBranch).toBeNull();
    expect(info.gitDirty).toBeNull();
    expect(info.workerOlderThanDist).toBe(false);
  });

  it("does not treat a caller cwd dist as an agentmemory dist build", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentmemory-runtime-cwd-"));
    const originalCwd = process.cwd();
    try {
      const userProjectDist = join(dir, "user-project", "dist");
      await mkdir(userProjectDist, { recursive: true });
      const userDistFile = join(userProjectDist, "index.mjs");
      await writeFile(userDistFile, "export const userProject = true;\n");
      const mtimeMs = (await stat(userDistFile)).mtimeMs;
      process.chdir(join(dir, "user-project"));

      const source = readFileSync(join(import.meta.dirname, "../src/runtime/info.ts"), "utf-8");
      expect(source).not.toContain("process.cwd()");

      const provider = createRuntimeInfoProvider({
        now: () => new Date(mtimeMs - 1000),
        git: async () => ({ gitCommit: "abc1234", gitBranch: "main", gitDirty: false }),
      });
      const info = await provider.getRuntimeInfo();

      expect(info.workerOlderThanDist).toBe(false);
    } finally {
      process.chdir(originalCwd);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("checks dist files from bundled and source runtime locations", () => {
    const source = readFileSync(join(import.meta.dirname, "../src/runtime/info.ts"), "utf-8");

    expect(source).toContain('join(runtimeDir, "index.mjs")');
    expect(source).toContain('join(runtimeDir, "cli.mjs")');
    expect(source).toContain('join(packageRoot, "dist", "index.mjs")');
    expect(source).not.toContain('join(process.cwd(), "dist", "index.mjs")');
  });
});
