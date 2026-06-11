import { stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import type { RuntimeInfo } from "../types.js";

const execFileAsync = promisify(execFile);

type GitInfo = Pick<RuntimeInfo, "gitCommit" | "gitBranch" | "gitDirty">;

export interface RuntimeInfoProvider {
  getRuntimeInfo(): Promise<RuntimeInfo>;
}

interface RuntimeInfoProviderOptions {
  now?: () => Date;
  git?: () => Promise<GitInfo>;
  distFiles?: string[];
  packageRoot?: string;
}

const runtimeDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = basename(runtimeDir) === "runtime"
  ? join(runtimeDir, "..", "..")
  : join(runtimeDir, "..");
const defaultDistFiles = [
  join(runtimeDir, "index.mjs"),
  join(runtimeDir, "cli.mjs"),
  join(packageRoot, "dist", "index.mjs"),
  join(packageRoot, "dist", "cli.mjs"),
  join(runtimeDir, "..", "index.mjs"),
  join(runtimeDir, "..", "cli.mjs"),
];

async function readGitInfo(cwd: string): Promise<GitInfo> {
  try {
    const [commit, branch, status] = await Promise.all([
      execFileAsync("git", ["rev-parse", "--short", "HEAD"], { cwd }),
      execFileAsync("git", ["branch", "--show-current"], { cwd }),
      execFileAsync("git", ["status", "--porcelain"], { cwd }),
    ]);
    return {
      gitCommit: commit.stdout.trim() || null,
      gitBranch: branch.stdout.trim() || null,
      gitDirty: status.stdout.trim().length > 0,
    };
  } catch {
    return { gitCommit: null, gitBranch: null, gitDirty: null };
  }
}

async function latestDistMtime(distFiles: string[]): Promise<Date | null> {
  const mtimes = await Promise.all(
    distFiles.map(async (file) => {
      try {
        return (await stat(file)).mtime;
      } catch {
        return null;
      }
    }),
  );
  return mtimes.reduce<Date | null>((latest, mtime) => {
    if (!mtime) return latest;
    if (!latest || mtime.getTime() > latest.getTime()) return mtime;
    return latest;
  }, null);
}

export function createRuntimeInfoProvider(
  options: RuntimeInfoProviderOptions = {},
): RuntimeInfoProvider {
  const workerStartedAtDate = options.now ? options.now() : new Date();
  const workerStartedAt = workerStartedAtDate.toISOString();
  const resolvedPackageRoot = options.packageRoot ?? packageRoot;
  const distFiles = options.distFiles ?? defaultDistFiles;
  const gitReader = options.git ?? (() => readGitInfo(resolvedPackageRoot));
  const gitInfoPromise = gitReader().catch(() => ({
    gitCommit: null,
    gitBranch: null,
    gitDirty: null,
  }));

  return {
    async getRuntimeInfo(): Promise<RuntimeInfo> {
      const [gitInfo, distMtime] = await Promise.all([
        gitInfoPromise,
        latestDistMtime(distFiles),
      ]);
      const updateAvailable = distMtime ? distMtime.getTime() > workerStartedAtDate.getTime() : false;
      return {
        workerStartedAt,
        gitCommit: gitInfo.gitCommit,
        gitBranch: gitInfo.gitBranch,
        gitDirty: gitInfo.gitDirty,
        latestDistMtime: distMtime ? distMtime.toISOString() : null,
        workerOlderThanDist: updateAvailable,
        updateAvailable,
        updatePendingRestart: updateAvailable,
        nextActivation: "next_open_or_manual_refresh",
      };
    },
  };
}

export const runtimeInfoProvider = createRuntimeInfoProvider();
