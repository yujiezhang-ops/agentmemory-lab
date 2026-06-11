import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

const servers: Server[] = [];

function listen(server: Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address === "object") resolve(address.port);
      else reject(new Error("server did not bind to a TCP port"));
    });
  });
}

async function startViewerFixture(): Promise<number> {
  return listen(createServer((req, res) => {
    const url = req.url || "";
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (url.startsWith("/demo/browser-extension.html")) {
      res.end("<div id=\"agentmemory-demo-input\"></div>");
      return;
    }
    res.end("<div id=\"view-dashboard\"></div>");
  }));
}

async function startApiFixture(body: Record<string, unknown>): Promise<number> {
  return listen(createServer((req, res) => {
    if ((req.url || "").startsWith("/agentmemory/health")) {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(body));
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  }));
}

function runCheck(
  apiPort: number,
  viewerPort: number,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["scripts/check-workbench-status.mjs"], {
      cwd: new URL("..", import.meta.url),
      env: {
        ...process.env,
        III_REST_PORT: String(apiPort),
        AGENTMEMORY_VIEWER_PORT: String(viewerPort),
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
  })));
});

describe("check-workbench-status runtime diagnostics", () => {
  it("fails with a restart hint when health has no runtime metadata", async () => {
    const viewerPort = await startViewerFixture();
    const apiPort = await startApiFixture({
      status: "healthy",
      version: "0.9.24",
      viewerPort,
      viewerSkipped: false,
    });

    const result = await runCheck(apiPort, viewerPort);

    expect(result.code).toBe(1);
    expect(result.stdout).toContain("疑似旧 worker，请重启");
  });

  it("reports pending updates without failing local interactive checks", async () => {
    const viewerPort = await startViewerFixture();
    const apiPort = await startApiFixture({
      status: "healthy",
      version: "0.9.24",
      viewerPort,
      viewerSkipped: false,
      runtime: {
        workerStartedAt: "2026-06-11T01:00:00.000Z",
        gitCommit: "abc1234",
        gitBranch: "feature/runtime",
        gitDirty: false,
        latestDistMtime: "2026-06-11T01:05:00.000Z",
        workerOlderThanDist: true,
        updateAvailable: true,
        updatePendingRestart: true,
        nextActivation: "next_open_or_manual_refresh",
      },
    });

    const result = await runCheck(apiPort, viewerPort);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("下一次打开或手动刷新后应用");
    expect(result.stdout).toContain("abc1234");
  });

  it("fails on pending updates in CI or delivery checks", async () => {
    const viewerPort = await startViewerFixture();
    const apiPort = await startApiFixture({
      status: "healthy",
      version: "0.9.24",
      viewerPort,
      viewerSkipped: false,
      runtime: {
        workerStartedAt: "2026-06-11T01:00:00.000Z",
        gitCommit: "abc1234",
        gitBranch: "feature/runtime",
        gitDirty: false,
        latestDistMtime: "2026-06-11T01:05:00.000Z",
        workerOlderThanDist: true,
        updateAvailable: true,
        updatePendingRestart: true,
        nextActivation: "next_open_or_manual_refresh",
      },
    });

    const result = await runCheck(apiPort, viewerPort, { CI: "1" });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain("下一次打开或手动刷新后应用");
    expect(result.stdout).toContain("abc1234");
  });

  it("keeps the OK path when runtime metadata is fresh", async () => {
    const viewerPort = await startViewerFixture();
    const apiPort = await startApiFixture({
      status: "healthy",
      version: "0.9.24",
      viewerPort,
      viewerSkipped: false,
      runtime: {
        workerStartedAt: "2026-06-11T01:05:00.000Z",
        gitCommit: "abc1234",
        gitBranch: "feature/runtime",
        gitDirty: true,
        latestDistMtime: "2026-06-11T01:00:00.000Z",
        workerOlderThanDist: false,
        updateAvailable: false,
        updatePendingRestart: false,
        nextActivation: "next_open_or_manual_refresh",
      },
    });

    const result = await runCheck(apiPort, viewerPort);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Worker:");
    expect(result.stdout).toContain("abc1234");
    expect(result.stdout).toContain("Open:");
  });
});
