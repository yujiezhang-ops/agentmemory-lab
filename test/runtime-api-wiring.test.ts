import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");

function readText(relativePath: string): string {
  return readFileSync(join(ROOT, relativePath), "utf-8");
}

describe("runtime info API wiring", () => {
  it("adds full runtime metadata to health without new endpoints", () => {
    const api = readText("src/triggers/api.ts");

    expect(api).toContain('from "../runtime/info.js"');
    expect(api).toContain("runtimeInfoProvider.getRuntimeInfo()");
    expect(api).toContain("updateAvailable");
    expect(api).toContain("updatePendingRestart");
    expect(api).toContain("nextActivation");
    expect(api).toMatch(/body:\s*\{[\s\S]*status,[\s\S]*service:\s*"agentmemory"[\s\S]*runtime[,}]/);
    expect(api).not.toContain("/agentmemory/runtime");
  });

  it("keeps livez runtime minimal without git or dist details", () => {
    const api = readText("src/triggers/api.ts");
    const livenessBlock = api.slice(
      api.indexOf('sdk.registerFunction("api::liveness"'),
      api.indexOf('sdk.registerTrigger({', api.indexOf('sdk.registerFunction("api::liveness"')),
    );

    expect(livenessBlock).toContain("runtime:");
    expect(livenessBlock).toContain("workerStartedAt");
    expect(livenessBlock).toContain("workerOlderThanDist");
    expect(livenessBlock).toContain("updateAvailable");
    expect(livenessBlock).toContain("updatePendingRestart");
    expect(livenessBlock).toContain("nextActivation");
    expect(livenessBlock).not.toContain("gitCommit");
    expect(livenessBlock).not.toContain("gitBranch");
    expect(livenessBlock).not.toContain("gitDirty");
    expect(livenessBlock).not.toContain("latestDistMtime");
  });
});
