import { describe, expect, it, beforeEach } from "vitest";
import { registerSessionHighlightsFunction } from "../src/functions/session-highlights.js";
import type {
  CompressedObservation,
  RawObservation,
  Session,
  SessionHighlightsView,
} from "../src/types.js";

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    get: async <T>(scope: string, key: string): Promise<T | null> =>
      (store.get(scope)?.get(key) as T) ?? null,
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    list: async <T>(scope: string): Promise<T[]> => {
      const entries = store.get(scope);
      return entries ? (Array.from(entries.values()) as T[]) : [];
    },
  };
}

function mockSdk() {
  const functions = new Map<string, Function>();
  return {
    functions,
    registerFunction: (idOrOpts: string | { id: string }, handler: Function) => {
      const id = typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id;
      functions.set(id, handler);
    },
    trigger: async (
      idOrInput: string | { function_id: string; payload: unknown },
      data?: unknown,
    ) => {
      const id = typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload = typeof idOrInput === "string" ? data : idOrInput.payload;
      const fn = functions.get(id);
      if (!fn) throw new Error(`No function: ${id}`);
      return fn(payload);
    },
  };
}

function makeObs(
  id: string,
  timestamp: string,
  patch: Partial<CompressedObservation>,
): CompressedObservation {
  return {
    id,
    sessionId: "ses_highlights",
    timestamp,
    type: "other",
    title: id,
    facts: [],
    narrative: "",
    concepts: [],
    files: [],
    importance: 5,
    ...patch,
  };
}

function makeRawObs(
  id: string,
  timestamp: string,
  patch: Partial<RawObservation>,
): RawObservation {
  return {
    id,
    sessionId: "ses_highlights",
    timestamp,
    hookType: "post_tool_use",
    toolName: "Bash",
    raw: {},
    ...patch,
  };
}

describe("mem::session-highlights", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV>;

  beforeEach(async () => {
    sdk = mockSdk();
    kv = mockKV();
    registerSessionHighlightsFunction(sdk as never, kv as never);

    const session: Session = {
      id: "ses_highlights",
      project: "agentmemory-lab",
      cwd: "/repo/agentmemory-lab",
      startedAt: "2026-06-11T01:00:00.000Z",
      endedAt: "2026-06-11T01:30:00.000Z",
      status: "completed",
      observationCount: 7,
      firstPrompt:
        "Build a zero-LLM session highlights backend and do not modify frontend design.",
    };
    await kv.set("mem:sessions", session.id, session);

    const observations = [
      makeObs("obs_user", "2026-06-11T01:00:01.000Z", {
        type: "conversation",
        title: "prompt_submit",
        narrative:
          "Build a zero-LLM session highlights backend and exclude LLM modules.",
        importance: 8,
      }),
      makeObs("obs_agent", "2026-06-11T01:03:00.000Z", {
        type: "conversation",
        title: "assistant response",
        narrative:
          "Agent output: Proposed a REST-only highlights API and explained the implementation plan.",
        importance: 7,
      }),
      makeObs("obs_mcp", "2026-06-11T01:05:00.000Z", {
        type: "other",
        title: "memory_smart_search",
        narrative: "Called MCP memory_smart_search for prior session context.",
        importance: 6,
      }),
      makeObs("obs_cmd", "2026-06-11T01:10:00.000Z", {
        type: "command_run",
        title: "Bash",
        subtitle: '{"command":"npm test -- --run test/session-highlights.test.ts"}',
        narrative:
          "Ran command npm test -- --run test/session-highlights.test.ts. Tests: 12 passed, 0 failed.",
        importance: 8,
      }),
      makeObs("obs_fail", "2026-06-11T01:15:00.000Z", {
        type: "error",
        title: "Bash error",
        narrative: "Command failed with exit 1 because sessionId was missing.",
        importance: 9,
      }),
      makeObs("obs_file", "2026-06-11T01:20:00.000Z", {
        type: "file_edit",
        title: "Edit src/functions/session-highlights.ts",
        narrative:
          "Generated important backend file and updated the API endpoint registration.",
        files: ["src/functions/session-highlights.ts", "src/triggers/api.ts"],
        importance: 8,
      }),
      makeObs("obs_skill", "2026-06-11T01:25:00.000Z", {
        type: "task",
        title: "Skill follow-up",
        narrative:
          "TODO: promote this heuristic into a Skill if repeated across sessions.",
        importance: 7,
      }),
      makeRawObs("raw_prompt", "2026-06-11T01:26:00.000Z", {
        hookType: "prompt_submit",
        userPrompt: "把会话重点限制为用户和 Agent 在对话框里真实说过的话。",
      }),
      makeRawObs("raw_agent", "2026-06-11T01:27:00.000Z", {
        hookType: "stop",
        assistantResponse:
          "我会把 highlights 改成 conversation-only，并保留现有 REST 响应结构。",
      }),
      makeRawObs("raw_tool_pollution", "2026-06-11T01:28:00.000Z", {
        hookType: "post_tool_use",
        toolName: "exec_command",
        toolInput: {
          command: "npm test -- --run test/session-highlights.test.ts",
        },
        toolOutput: {
          stdout: "failed error apply_patch function_id toolInput toolOutput",
        },
        raw: {
          function_id: "mem::session-highlights",
          payload: { command: "apply_patch" },
        },
      }),
    ];
    for (const obs of observations) {
      await kv.set("mem:obs:ses_highlights", obs.id, obs);
    }
  });

  it("builds conversation-only highlights without an LLM provider", async () => {
    const result = (await sdk.trigger("mem::session-highlights", {
      sessionId: "ses_highlights",
      maxItems: 20,
    })) as SessionHighlightsView;

    expect(result.success).toBe(true);
    expect(result.session.id).toBe("ses_highlights");
    expect(result.coverage.llmUsed).toBe(false);
    expect(result.coverage.hasAssistantOutputs).toBe(true);
    expect(result.stats.observationCount).toBe(10);

    const categories = result.highlights.map((h) => h.category);
    expect(new Set(categories)).toEqual(new Set(["goal", "agent_output"]));
    expect(categories).not.toContain("mcp");
    expect(categories).not.toContain("command");
    expect(categories).not.toContain("skill");
    expect(categories).not.toContain("failure");
    expect(categories).not.toContain("validation");
    expect(categories).not.toContain("file");
    expect(categories).not.toContain("todo");
    expect(result.stats.fileCount).toBe(0);
    expect(result.stats.toolCount).toBe(0);
    expect(result.stats.categoryCounts.goal).toBeGreaterThan(0);
    expect(result.stats.categoryCounts.agent_output).toBeGreaterThan(0);
    expect(result.stats.categoryCounts.failure).toBe(0);
    expect(result.stats.categoryCounts.validation).toBe(0);
    expect(result.stats.categoryCounts.file).toBe(0);
    expect(result.stats.categoryCounts.todo).toBe(0);

    const summaries = result.highlights.map((h) => h.summary).join("\n");
    expect(summaries).toContain("Build a zero-LLM session highlights backend");
    expect(summaries).toContain("把会话重点限制为用户和 Agent");
    expect(summaries).toContain("conversation-only");
    expect(summaries).not.toContain("npm test");
    expect(summaries).not.toContain("sessionId was missing");
    expect(summaries).not.toContain("src/functions/session-highlights.ts");
    expect(summaries).not.toContain("apply_patch");
    expect(summaries).not.toContain("function_id");
    expect(summaries).not.toContain("toolInput");

    const titles = result.highlights.map((h) => h.title);
    expect(titles).not.toContain("Initial user goal");
    expect(titles).not.toContain("Agent output");
    expect(titles).not.toContain("prompt_submit");
  });

  it("generates dialogue titles from Chinese prompt and agent response text", async () => {
    await kv.set("mem:sessions", "cn_titles", {
      id: "cn_titles",
      project: "agentmemory-lab",
      cwd: "/repo/agentmemory-lab",
      startedAt: "2026-06-11T03:00:00.000Z",
      status: "completed",
      observationCount: 2,
      firstPrompt: "会话重点展示中有几点展示的问题，请审查并构建工作计划",
    } satisfies Session);
    await kv.set("mem:obs:cn_titles", "cn_agent", makeRawObs(
      "cn_agent",
      "2026-06-11T03:01:00.000Z",
      {
        sessionId: "cn_titles",
        hookType: "stop",
        assistantResponse: "我会先审查当前链路，再整理一个可执行的修复计划。",
      },
    ));

    const result = (await sdk.trigger("mem::session-highlights", {
      sessionId: "cn_titles",
      maxItems: 10,
    })) as SessionHighlightsView;

    const goal = result.highlights.find((h) => h.category === "goal");
    const agent = result.highlights.find((h) => h.category === "agent_output");
    expect(goal?.title).toBe("会话重点展示中的问题");
    expect(agent?.title).toBe("我会先审查当前链路");
    expect(result.highlights.map((h) => h.title).join("\n")).not.toMatch(/Initial user goal|Agent output|prompt_submit/);
  });

  it("keeps the latest agent output within maxItems when goals overflow the limit", async () => {
    await kv.set("mem:sessions", "overflow_agent", {
      id: "overflow_agent",
      project: "agentmemory-lab",
      cwd: "/repo/agentmemory-lab",
      startedAt: "2026-06-11T04:00:00.000Z",
      status: "completed",
      observationCount: 15,
      firstPrompt: "会话重点展示中的第 0 个用户目标",
    } satisfies Session);

    for (let index = 1; index <= 13; index += 1) {
      await kv.set("mem:obs:overflow_agent", `goal_${index}`, makeRawObs(
        `goal_${index}`,
        `2026-06-11T04:${String(index).padStart(2, "0")}:00.000Z`,
        {
          sessionId: "overflow_agent",
          hookType: "prompt_submit",
          userPrompt: `会话重点展示中的第 ${index} 个用户目标`,
        },
      ));
    }
    await kv.set("mem:obs:overflow_agent", "agent_early", makeRawObs(
      "agent_early",
      "2026-06-11T04:20:00.000Z",
      {
        sessionId: "overflow_agent",
        hookType: "stop",
        assistantResponse: "我会先整理已有会话重点。",
      },
    ));
    await kv.set("mem:obs:overflow_agent", "agent_latest", makeRawObs(
      "agent_latest",
      "2026-06-11T04:21:00.000Z",
      {
        sessionId: "overflow_agent",
        hookType: "stop",
        assistantResponse: "我会给出最终修复计划，并说明验证命令。",
      },
    ));

    const result = (await sdk.trigger("mem::session-highlights", {
      sessionId: "overflow_agent",
      maxItems: 12,
    })) as SessionHighlightsView;

    expect(result.highlights).toHaveLength(12);
    const agentOutputs = result.highlights.filter((h) => h.category === "agent_output");
    expect(agentOutputs).toHaveLength(1);
    expect(agentOutputs[0]?.summary).toContain("我会给出最终修复计划");
    expect(result.stats.categoryCounts.agent_output).toBe(1);
    expect(result.stats.highlightCount).toBe(12);
  });

  it("treats role-lost compressed agent plan output as agent_output", async () => {
    await kv.set("mem:sessions", "role_lost_agent", {
      id: "role_lost_agent",
      project: "agentmemory-lab",
      cwd: "/repo/agentmemory-lab",
      startedAt: "2026-06-11T06:00:00.000Z",
      status: "completed",
      observationCount: 2,
      firstPrompt: "请构建零 LLM 重要信息抽取计划。",
    } satisfies Session);
    await kv.set("mem:obs:role_lost_agent", "role_lost_user", makeObs(
      "role_lost_user",
      "2026-06-11T06:00:01.000Z",
      {
        sessionId: "role_lost_agent",
        type: "conversation",
        title: "prompt_submit",
        narrative: "请构建零 LLM 重要信息抽取计划。",
      },
    ));
    await kv.set("mem:obs:role_lost_agent", "role_lost_plan", makeObs(
      "role_lost_plan",
      "2026-06-11T06:01:00.000Z",
      {
        sessionId: "role_lost_agent",
        type: "conversation",
        title: "prompt_submit",
        narrative:
          "# 零 LLM 重要信息抽取 v1 计划\n\n## Summary\n目标是先做一个后端抽取器。\n\n## Key Changes\n- 使用现有 observation 数据。\n\n## Test Plan\n- npm test。",
      },
    ));

    const result = (await sdk.trigger("mem::session-highlights", {
      sessionId: "role_lost_agent",
      maxItems: 12,
    })) as SessionHighlightsView;

    const agent = result.highlights.find((h) => h.sourceObservationId === "role_lost_plan");
    expect(agent?.category).toBe("agent_output");
    expect(agent?.summary).toContain("零 LLM 重要信息抽取");
    expect(result.coverage.hasAssistantOutputs).toBe(true);
    expect(result.stats.categoryCounts.agent_output).toBe(1);
  });

  it("keeps user-pasted plans and review findings as goals when roles are compressed away", async () => {
    await kv.set("mem:sessions", "role_lost_user_plan", {
      id: "role_lost_user_plan",
      project: "agentmemory-lab",
      cwd: "/repo/agentmemory-lab",
      startedAt: "2026-06-11T06:10:00.000Z",
      status: "completed",
      observationCount: 2,
      firstPrompt: "PLEASE IMPLEMENT THIS PLAN:",
    } satisfies Session);
    await kv.set("mem:obs:role_lost_user_plan", "user_pasted_plan", makeObs(
      "user_pasted_plan",
      "2026-06-11T06:10:01.000Z",
      {
        sessionId: "role_lost_user_plan",
        type: "conversation",
        title: "prompt_submit",
        narrative:
          "PLEASE IMPLEMENT THIS PLAN:\n# 会话重点修复计划\n\n## Summary\n只展示用户和 Agent。",
      },
    ));
    await kv.set("mem:obs:role_lost_user_plan", "review_findings", makeObs(
      "review_findings",
      "2026-06-11T06:11:00.000Z",
      {
        sessionId: "role_lost_user_plan",
        type: "conversation",
        title: "prompt_submit",
        narrative:
          "Findings\nP1: Agent 回复仍可能被 maxItems=12 截断掉。\nP2: 前端旧信息块仍未清理。",
      },
    ));

    const result = (await sdk.trigger("mem::session-highlights", {
      sessionId: "role_lost_user_plan",
      maxItems: 12,
    })) as SessionHighlightsView;

    expect(result.highlights.every((h) => h.category === "goal")).toBe(true);
    expect(result.coverage.hasAssistantOutputs).toBe(false);
    expect(result.stats.categoryCounts.agent_output).toBe(0);
  });

  it("keeps normal agent prose when assistant response is followed by tool or JSON noise", async () => {
    await kv.set("mem:sessions", "mixed_agent_noise", {
      id: "mixed_agent_noise",
      project: "agentmemory-lab",
      cwd: "/repo/agentmemory-lab",
      startedAt: "2026-06-11T05:00:00.000Z",
      status: "completed",
      observationCount: 2,
      firstPrompt: "请审查会话重点展示中的问题。",
    } satisfies Session);
    await kv.set("mem:obs:mixed_agent_noise", "agent_mixed_noise", makeRawObs(
      "agent_mixed_noise",
      "2026-06-11T05:01:00.000Z",
      {
        sessionId: "mixed_agent_noise",
        hookType: "stop",
        assistantResponse:
          "我会先审查当前链路，并给出修复计划。\n{\"function_id\":\"mem::session-highlights\",\"toolInput\":{\"command\":\"npm test\"}}\nexec_command apply_patch",
      },
    ));

    const result = (await sdk.trigger("mem::session-highlights", {
      sessionId: "mixed_agent_noise",
      maxItems: 10,
    })) as SessionHighlightsView;

    const agent = result.highlights.find((h) => h.category === "agent_output");
    expect(agent?.summary).toBe("我会先审查当前链路，并给出修复计划。");
    expect(agent?.title).toBe("我会先审查当前链路");
    expect(agent?.summary).not.toMatch(/function_id|toolInput|exec_command|apply_patch|npm test/);
    expect(result.coverage.hasAssistantOutputs).toBe(true);
    expect(result.coverage.missingAssistantOutputs).toBe(false);
  });

  it("keeps natural language that mentions tool command names", async () => {
    await kv.set("mem:sessions", "tool_name_mentions", {
      id: "tool_name_mentions",
      project: "agentmemory-lab",
      cwd: "/repo/agentmemory-lab",
      startedAt: "2026-06-11T05:10:00.000Z",
      status: "completed",
      observationCount: 2,
      firstPrompt: "请说明为什么这次会话重点没有展示 Agent 回复。",
    } satisfies Session);
    await kv.set("mem:obs:tool_name_mentions", "agent_tool_name_mentions", makeRawObs(
      "agent_tool_name_mentions",
      "2026-06-11T05:11:00.000Z",
      {
        sessionId: "tool_name_mentions",
        hookType: "stop",
        assistantResponse:
          "我会解释 exec_command 和 apply_patch 为什么只是工具名，并继续保留这句正常回复。",
      },
    ));

    const result = (await sdk.trigger("mem::session-highlights", {
      sessionId: "tool_name_mentions",
      maxItems: 10,
    })) as SessionHighlightsView;

    const agent = result.highlights.find((h) => h.category === "agent_output");
    expect(agent?.summary).toBe("我会解释 exec_command 和 apply_patch 为什么只是工具名，并继续保留这句正常回复。");
    expect(result.coverage.hasAssistantOutputs).toBe(true);
  });

  it("returns a stable empty view when a session has no observations", async () => {
    await kv.set("mem:sessions", "empty", {
      id: "empty",
      project: "agentmemory-lab",
      cwd: "/repo/agentmemory-lab",
      startedAt: "2026-06-11T02:00:00.000Z",
      status: "active",
      observationCount: 0,
    } satisfies Session);

    const result = (await sdk.trigger("mem::session-highlights", {
      sessionId: "empty",
    })) as SessionHighlightsView;

    expect(result.success).toBe(true);
    expect(result.highlights).toEqual([]);
    expect(result.coverage.hasAssistantOutputs).toBe(false);
    expect(result.coverage.missingAssistantOutputs).toBe(true);
  });

  it("rejects missing sessionId and reports missing sessions", async () => {
    const invalid = await sdk.trigger("mem::session-highlights", {});
    expect(invalid).toMatchObject({ success: false, error: "sessionId is required" });

    const missing = await sdk.trigger("mem::session-highlights", {
      sessionId: "missing",
    });
    expect(missing).toMatchObject({ success: false, error: "session_not_found" });
  });

  it("ignores source reads, command JSON, tool IO, and operational error words", async () => {
    await kv.set("mem:obs:ses_highlights", "obs_source_read", makeObs(
      "obs_source_read",
      "2026-06-11T01:28:00.000Z",
      {
        type: "file_read",
        title: "Read src/functions/session-highlights.ts",
        narrative:
          "function isValidationText(text) { return text.includes('failed') || text.includes('error') || text.includes('test'); }",
        files: ["src/functions/session-highlights.ts"],
        importance: 6,
      },
    ));

    await kv.set("mem:obs:ses_highlights", "obs_readonly_shell", makeObs(
      "obs_readonly_shell",
      "2026-06-11T01:29:00.000Z",
      {
        type: "command_run",
        title: "Bash",
        subtitle: '{"command":"nl -ba src/functions/session-highlights.ts | sed -n \'1,80p\'"}',
        narrative:
          "1 function isValidationText(text) { return text.includes('failed') || text.includes('error') || text.includes('test'); }",
        importance: 5,
      },
    ));

    const result = (await sdk.trigger("mem::session-highlights", {
      sessionId: "ses_highlights",
      maxItems: 50,
    })) as SessionHighlightsView;

    expect(result.highlights.map((h) => h.sourceObservationId)).not.toContain("obs_source_read");
    expect(result.highlights.map((h) => h.sourceObservationId)).not.toContain("obs_readonly_shell");
    expect(result.highlights.map((h) => h.sourceObservationId)).not.toContain("raw_tool_pollution");
    expect(new Set(result.highlights.map((h) => h.category))).toEqual(new Set([
      "goal",
      "agent_output",
    ]));
  });

  it("filters JSON-shaped and tool-trace conversation text before adding highlights", async () => {
    await kv.set("mem:obs:ses_highlights", "obs_json_conversation", makeObs(
      "obs_json_conversation",
      "2026-06-11T01:31:00.000Z",
      {
        type: "conversation",
        title: "conversation",
        narrative: '{"command":"npm test","toolInput":{"file":"src/index.ts"}}',
      },
    ));
    await kv.set("mem:obs:ses_highlights", "raw_tool_trace_prompt", makeRawObs(
      "raw_tool_trace_prompt",
      "2026-06-11T01:32:00.000Z",
      {
        hookType: "prompt_submit",
        userPrompt: "exec_command apply_patch toolOutput function_id",
      },
    ));

    const result = (await sdk.trigger("mem::session-highlights", {
      sessionId: "ses_highlights",
      maxItems: 50,
    })) as SessionHighlightsView;

    expect(result.highlights.map((h) => h.sourceObservationId)).not.toContain("obs_json_conversation");
    expect(result.highlights.map((h) => h.sourceObservationId)).not.toContain("raw_tool_trace_prompt");
    expect(result.highlights.map((h) => h.summary).join("\n")).not.toContain('"command"');
  });
});
