import { describe, expect, it } from "vitest";
import { extractImportantInfo, isHighlightCandidate } from "../src/functions/important-info.js";
import type { CompressedObservation, Session } from "../src/types.js";

function session(patch: Partial<Session> = {}): Session {
  return {
    id: "ses_extract",
    project: "agentmemory-lab",
    cwd: "/repo/agentmemory-lab",
    startedAt: "2026-06-11T01:00:00.000Z",
    status: "completed",
    observationCount: 0,
    ...patch,
  };
}

function obs(
  id: string,
  patch: Partial<CompressedObservation>,
): CompressedObservation {
  return {
    id,
    sessionId: "ses_extract",
    timestamp: `2026-06-11T01:${String(Math.max(0, Number(id.replace(/\D/g, "")) || 0)).padStart(2, "0")}:00.000Z`,
    type: "other",
    title: id,
    facts: [],
    narrative: "",
    concepts: [],
    files: [],
    importance: 5,
    confidence: 0.5,
    ...patch,
  };
}

describe("extractImportantInfo", () => {
  it("extracts explicit todo and follow-up expressions without an LLM", () => {
    const result = extractImportantInfo(session({ firstPrompt: "Ship zero-LLM summaries" }), [
      obs("obs_1", {
        type: "conversation",
        title: "assistant response",
        narrative: "Next step: wire the noop provider fallback and TODO add regression coverage.",
      }),
      obs("obs_2", {
        type: "task",
        title: "follow-up",
        narrative: "需要后续补一个 review queue action 候选，但 v1 先不自动创建。",
      }),
    ]);

    expect(result.candidates.some((c) => c.category === "todo" && c.text.includes("TODO"))).toBe(true);
    expect(result.candidates.some((c) => c.category === "follow_up" && c.text.includes("后续"))).toBe(true);
    expect(result.summary.keyDecisions).toEqual([]);
    expect(result.coverage.llmUsed).toBe(false);
  });

  it("extracts failures, validation passes, modified files, and searchable concepts", () => {
    const result = extractImportantInfo(session(), [
      obs("obs_1", {
        type: "error",
        title: "Bash error",
        narrative: "Command failed with exit code 1: TypeError: Cannot read properties of undefined.",
      }),
      obs("obs_2", {
        type: "command_run",
        title: "npm test",
        narrative: "npm test -- --run test/important-info.test.ts passed: 12 passed, 0 failed.",
        files: ["test/important-info.test.ts"],
      }),
      obs("obs_3", {
        type: "file_edit",
        title: "Edit src/functions/important-info.ts",
        narrative: "Updated src/functions/important-info.ts and src/functions/summarize.ts.",
        files: ["src/functions/important-info.ts", "src/functions/summarize.ts"],
      }),
    ]);

    expect(result.candidates.some((c) => c.category === "failure" && c.text.includes("exit code 1"))).toBe(true);
    expect(result.candidates.some((c) => c.category === "validation" && c.text.includes("passed"))).toBe(true);
    expect(result.summary.filesModified).toEqual([
      "test/important-info.test.ts",
      "src/functions/important-info.ts",
      "src/functions/summarize.ts",
    ]);
    expect(result.summary.concepts).toEqual(
      expect.arrayContaining(["important-info", "summarize", "test"]),
    );
  });

  it("deduplicates repeated candidates and keeps the higher-importance source", () => {
    const result = extractImportantInfo(session(), [
      obs("obs_1", {
        type: "task",
        title: "todo",
        narrative: "TODO: add zero-LLM summary fallback.",
        importance: 4,
      }),
      obs("obs_2", {
        type: "task",
        title: "todo",
        narrative: "TODO: add zero-LLM summary fallback.",
        importance: 9,
      }),
    ]);

    const todos = result.candidates.filter((c) => c.category === "todo");
    expect(todos).toHaveLength(1);
    expect(todos[0].sourceObservationId).toBe("obs_2");
    expect(todos[0].importance).toBeGreaterThan(8);
  });

  it("does not classify read-only source content as failure, todo, or validation", () => {
    const result = extractImportantInfo(session(), [
      obs("obs_1", {
        type: "file_read",
        title: "Read src/functions/session-highlights.ts",
        narrative:
          "function example() { // TODO error: failed test should stay source text }",
        files: ["src/functions/session-highlights.ts"],
      }),
      obs("obs_2", {
        type: "search",
        title: "rg TODO failed",
        narrative: "src/viewer/index.html: TODO: failed test error: check passed",
      }),
      obs("obs_3", {
        type: "web_fetch",
        title: "Fetched docs",
        narrative: "Documentation mentions failed tests, error states, TODO items, and validation passed.",
      }),
    ]);

    expect(result.candidates.map((c) => c.category)).not.toContain("failure");
    expect(result.candidates.map((c) => c.category)).not.toContain("todo");
    expect(result.candidates.map((c) => c.category)).not.toContain("validation");
    expect(result.summary.filesModified).toContain("src/functions/session-highlights.ts");
    expect(result.summary.concepts).toEqual(expect.arrayContaining(["session-highlights"]));
  });

  it("only extracts command validation and failure from explicit command result signals", () => {
    const result = extractImportantInfo(session(), [
      obs("obs_1", {
        type: "command_run",
        title: "Bash",
        subtitle: '{"command":"npm test -- --run test/important-info.test.ts"}',
        narrative: "npm test -- --run test/important-info.test.ts passed: 12 passed, 0 failed.",
      }),
      obs("obs_2", {
        type: "command_run",
        title: "Bash",
        subtitle: '{"command":"npm run build"}',
        narrative: "Command failed with exit code 1: tsdown build failed.",
      }),
      obs("obs_3", {
        type: "command_run",
        title: "Bash",
        subtitle: '{"command":"rg failed src/functions/session-highlights.ts"}',
        narrative:
          "1 function isValidationText(text) { return text.includes('failed') || text.includes('error') || text.includes('test'); }",
      }),
    ]);

    const validation = result.candidates.filter((c) => c.category === "validation");
    const failures = result.candidates.filter((c) => c.category === "failure");
    expect(validation).toHaveLength(1);
    expect(validation[0].sourceObservationId).toBe("obs_1");
    expect(failures).toHaveLength(1);
    expect(failures[0].sourceObservationId).toBe("obs_2");
    expect(result.candidates.map((c) => c.sourceObservationId)).not.toContain("obs_3");
  });

  it("keeps decision and lesson as internal important info but not highlight candidates", () => {
    const result = extractImportantInfo(session(), [
      obs("obs_1", {
        type: "decision",
        title: "Architecture decision",
        narrative: "Decision: keep session highlights conversation-only.",
      }),
      obs("obs_2", {
        type: "task",
        title: "Lesson candidate",
        narrative: "Lesson learned: source reads must not pollute highlights.",
      }),
    ]);

    expect(result.candidates.map((c) => c.category)).toEqual(["decision", "lesson"]);
    expect(result.candidates.every((c) => !isHighlightCandidate(c))).toBe(true);
    expect(result.summary.keyDecisions).toContain("Architecture decision | Decision: keep session highlights conversation-only.");
  });
});
