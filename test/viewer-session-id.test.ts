import * as vm from "node:vm";
import { describe, expect, it } from "vitest";
import { renderViewerDocument } from "../src/viewer/document.js";

function htmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function loadViewerSandbox() {
  const rendered = renderViewerDocument();
  expect(rendered.found).toBe(true);
  if (!rendered.found) throw new Error("viewer document not found");

  const scriptMatch = rendered.html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
  expect(scriptMatch).not.toBeNull();
  if (!scriptMatch) throw new Error("viewer script not found");

  const elements = new Map<string, any>();
  const documentListeners = new Map<string, Array<(event: any) => void>>();
  const windowListeners = new Map<string, Array<(event: any) => void>>();
  const createMockElement = (id = "") => {
    const attributes = new Map<string, string>();
    const classes = new Set<string>();
    const listeners = new Map<string, Array<(event?: unknown) => void>>();
    return {
      id,
      innerHTML: "",
      textContent: "",
      value: "",
      checked: false,
      dataset: {},
      style: {},
      listeners,
      classList: {
        add: (name: string) => classes.add(name),
        remove: (name: string) => classes.delete(name),
        contains: (name: string) => classes.has(name),
        toggle: (name: string, force?: boolean) => {
          const enabled = force ?? !classes.has(name);
          if (enabled) classes.add(name);
          else classes.delete(name);
          return enabled;
        },
      },
      addEventListener: (type: string, handler: (event?: unknown) => void) => {
        const current = listeners.get(type) || [];
        current.push(handler);
        listeners.set(type, current);
      },
      getAttribute: (name: string) => attributes.get(name) ?? null,
      setAttribute: (name: string, value: unknown) => {
        attributes.set(name, String(value));
      },
      // Added in #313 — switchTab toggles aria-selected via removeAttribute
      // on the non-active tab buttons. The mock previously only had
      // get/setAttribute, so the new hash-routing path threw TypeError.
      removeAttribute: (name: string) => {
        attributes.delete(name);
      },
      closest: () => null,
      querySelectorAll: () => [],
    };
  };
  const getElement = (id: string) => {
    if (!elements.has(id)) elements.set(id, createMockElement(id));
    return elements.get(id);
  };

  const tabs = [
    "dashboard",
    "graph",
    "memories",
    "timeline",
    "sessions",
    "lessons",
    "actions",
    "crystals",
    "audit",
    "activity",
    "profile",
    "replay",
  ];
  const tabButtons = tabs.map((tab) => ({ ...createMockElement(), dataset: { tab } }));
  const views = tabs.map((tab) => ({ ...createMockElement(`view-${tab}`), id: `view-${tab}` }));
  const checkboxes = [createMockElement(), createMockElement()].map((el) => ({ ...el, checked: false }));
  const querySelectorAll = (selector: string) => {
    if (selector === ".tab-bar button") return tabButtons;
    if (selector === ".view") return views;
    if (selector === 'input[type="checkbox"]') return checkboxes;
    return [];
  };

  const document = {
    documentElement: { dataset: {} },
    createElement: () => {
      let text = "";
      return {
        set textContent(value: unknown) {
          text = String(value ?? "");
        },
        get innerHTML() {
          return htmlEscape(text);
        },
      };
    },
    getElementById: getElement,
    querySelectorAll,
    addEventListener: (type: string, handler: (event: any) => void) => {
      const current = documentListeners.get(type) || [];
      current.push(handler);
      documentListeners.set(type, current);
    },
  };

  const sandbox: Record<string, any> = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    document,
    window: {
      location: {
        search: "",
        port: "3113",
        protocol: "http:",
        hostname: "localhost",
        host: "localhost:3113",
        origin: "http://localhost:3113",
      },
      matchMedia: () => ({ matches: false }),
      addEventListener: (type: string, handler: (event: any) => void) => {
        const current = windowListeners.get(type) || [];
        current.push(handler);
        windowListeners.set(type, current);
      },
    },
    // Stubbed in #313 — the viewer now calls history.replaceState
    // inside updateTabRoute → switchTab to drive the hash-route surface.
    // The vm sandbox is otherwise zero-globals so the call would
    // throw ReferenceError. No-op is fine for the rendering tests.
    history: { replaceState: () => {}, pushState: () => {} },
    location: {
      hash: "",
      pathname: "/",
      search: "",
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    WebSocket: function WebSocket() {},
    navigator: { userAgent: "vitest" },
    Element: function Element() {},
    alert: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    URLSearchParams,
    Date,
    Math,
    Promise,
    JSON,
    Array,
    Object,
    String,
    Number,
    parseInt,
    encodeURIComponent,
  };

  const scriptWithoutAutoStart = scriptMatch[1].replace(
    /\n\s*loadTab\('dashboard'\);\n\s*connectWs\(\);\n\s*startDashboardAutoRefresh\(\);\s*$/,
    "\n",
  );

  vm.createContext(sandbox);
  vm.runInContext(scriptWithoutAutoStart, sandbox);

  const dispatchDocumentClick = (target: any) => {
    for (const handler of documentListeners.get("click") || []) {
      handler({
        target,
        preventDefault: () => {},
        stopPropagation: () => {},
      });
    }
  };

  const dispatchDocumentEvent = (type: string, event: any = {}) => {
    for (const handler of documentListeners.get(type) || []) handler(event);
  };

  const dispatchWindowEvent = (type: string, event: any = {}) => {
    for (const handler of windowListeners.get(type) || []) handler(event);
  };

  return { sandbox, getElement, dispatchDocumentClick, dispatchDocumentEvent, dispatchWindowEvent };
}

async function flushPromises(times = 4) {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

describe("viewer session rendering", () => {
  it("does not throw when dashboard sessions are missing ids", () => {
    const { sandbox, getElement } = loadViewerSandbox();
    sandbox.state.dashboard = {
      loaded: true,
      health: { status: "healthy", health: {} },
      sessions: [{ status: "active", observationCount: 3, startedAt: "2026-05-13T12:00:00Z" }],
      memories: [],
      graphStats: null,
      recentAudit: [],
      lessons: [],
      crystals: [],
    };

    expect(() => sandbox.renderDashboard()).not.toThrow();
    expect(getElement("view-dashboard").innerHTML).toContain("未命名会话");
  });

  it("shows a low-interruption update pending hint when dashboard runtime is stale", () => {
    const { sandbox, getElement } = loadViewerSandbox();
    sandbox.state.dashboard = {
      loaded: true,
      health: {
        status: "healthy",
        health: {},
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
      },
      sessions: [],
      memories: [],
      graphStats: null,
      recentAudit: [],
      lessons: [],
      crystals: [],
      delivery: null,
    };

    expect(() => sandbox.renderDashboard()).not.toThrow();
    const html = getElement("view-dashboard").innerHTML;
    expect(html).toContain("更新待应用");
    expect(html).toContain("下一次打开或手动刷新后应用");
    expect(html).not.toContain("工作台需要重启");
  });

  it("marks dashboard stale on websocket updates without replacing the current dashboard DOM", async () => {
    const { sandbox, getElement } = loadViewerSandbox();
    const dashboard = getElement("view-dashboard");
    let healthRequests = 0;
    sandbox.fetch = async (input: unknown) => {
      const url = String(input);
      if (url.includes("/health")) healthRequests++;
      if (url.includes("/sessions")) {
        return {
          ok: true,
          json: async () => ({
            sessions: [
              {
                id: "dash-session",
                status: "active",
                observationCount: healthRequests,
                startedAt: "2026-06-11T08:00:00Z",
              },
            ],
          }),
        };
      }
      if (url.includes("/memories")) return { ok: true, json: async () => ({ memories: [] }) };
      if (url.includes("/audit")) return { ok: true, json: async () => ({ entries: [] }) };
      if (url.includes("/lessons")) return { ok: true, json: async () => ({ lessons: [] }) };
      if (url.includes("/health")) {
        return { ok: true, json: async () => ({ status: "healthy", health: {}, runtime: { workerOlderThanDist: false } }) };
      }
      return { ok: true, json: async () => ({}) };
    };

    sandbox.state.activeTab = "dashboard";
    await sandbox.loadDashboard();
    const before = dashboard.innerHTML;

    sandbox.routeWsMessage({
      observation: {
        id: "dash-obs-new",
        sessionId: "dash-session",
        timestamp: "2026-06-11T08:01:00Z",
      },
    });
    await flushPromises(12);

    expect(healthRequests).toBe(1);
    expect(sandbox.state.dashboard.stale).toBe(true);
    expect(dashboard.innerHTML).toBe(before);
    expect(dashboard.innerHTML).not.toContain("加载总览中");
  });

  it("does not throw when timeline and sessions tabs receive sessions missing ids", () => {
    const { sandbox, getElement } = loadViewerSandbox();
    const sessions = [{ status: "active", observationCount: 1, startedAt: "2026-05-13T12:00:00Z" }];

    sandbox.state.timeline.sessions = sessions;
    expect(() => sandbox.renderTimelineToolbar(sessions)).not.toThrow();
    expect(getElement("view-timeline").innerHTML).toContain("未归类");
    expect(getElement("view-timeline").innerHTML).not.toContain("undefined");

    sandbox.state.sessions.items = sessions;
    expect(() => sandbox.renderSessions()).not.toThrow();
    expect(getElement("view-sessions").innerHTML).toContain("未命名会话");

    const tabButtons = sandbox.document.querySelectorAll(".tab-bar button");
    expect(tabButtons.length).toBeGreaterThan(0);
    expect(() => sandbox.switchTab("sessions")).not.toThrow();
    expect(tabButtons.some((button: any) => button.classList.contains("active"))).toBe(true);
  });

  it("renders session highlights inside the session detail panel", async () => {
    const { sandbox, getElement } = loadViewerSandbox();
    const urls: string[] = [];
    sandbox.fetch = async (input: unknown) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("session/highlights")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            highlights: [
              {
                id: "goal_obs-1",
                sessionId: "session-1",
                category: "goal",
                title: "Initial user goal",
                summary: "会话重点展示中有几点展示的问题，请审查并构建工作计划",
                timestamp: "2026-06-11T08:00:00Z",
                files: [],
                importance: 9,
                confidence: 0.8,
              },
              {
                id: "agent_obs-2",
                sessionId: "session-1",
                category: "agent_output",
                title: "Agent output",
                summary: "我会先审查当前链路，再整理一个可执行的修复计划。",
                timestamp: "2026-06-11T08:05:00Z",
                files: [],
                importance: 8,
                confidence: 0.7,
              },
              {
                id: "validation_obs-3",
                sessionId: "session-1",
                category: "validation",
                title: "验证: npm test",
                summary: "npm test passed: 12 passed, 0 failed.",
                timestamp: "2026-06-11T08:06:00Z",
                files: ["test/session-highlights.test.ts"],
                importance: 8,
                confidence: 0.75,
              },
              {
                id: "todo_obs-4",
                sessionId: "session-1",
                category: "todo",
                title: "待办",
                summary: "TODO: review generated action candidates in v1.1.",
                timestamp: "2026-06-11T08:07:00Z",
                files: [],
                importance: 7,
                confidence: 0.7,
              },
            ],
          }),
        };
      }
      return { ok: true, json: async () => ({}) };
    };

    sandbox.state.sessions.items = [
      {
        id: "session-1",
        startedAt: "2026-06-11T08:00:00Z",
        project: "/Users/ppio/project",
        embeddedObservations: [
          {
            id: "obs-1",
            type: "conversation",
            timestamp: "2026-06-11T08:00:00Z",
            narrative: "用户提出目标",
          },
        ],
      },
    ];
    sandbox.state.sessions.selectedId = "session-1";

    await sandbox.renderSessionDetail();

    expect(urls.some((url) => url.includes("session/highlights?sessionId=session-1&maxItems=12"))).toBe(true);
    const detail = getElement("session-detail").innerHTML;
    expect(detail).toContain("会话重点");
    expect(detail).toContain("用户");
    expect(detail).toContain("Agent");
    expect(detail).toContain("会话重点展示中的问题");
    expect(detail).toContain("我会先审查当前链路");
    expect(detail).toContain("会话重点展示中有几点展示的问题");
    expect(detail).not.toContain("验证");
    expect(detail).not.toContain("npm test passed");
    expect(detail).not.toContain("待办");
    expect(detail).not.toContain("review generated action candidates");
    expect(detail).not.toContain("Initial user goal");
    expect(detail).not.toContain("Agent output");
  });

  it("shows only agent and session path in source info without old overview blocks", async () => {
    const { sandbox, getElement } = loadViewerSandbox();
    sandbox.fetch = async (input: unknown) => {
      const url = String(input);
      if (url.includes("session/highlights")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            highlights: [
              {
                id: "goal-1",
                sessionId: "source-session",
                category: "goal",
                title: "会话重点展示中的问题",
                summary: "会话重点展示中的问题需要继续审查。",
                files: [],
                importance: 9,
                confidence: 0.8,
              },
            ],
          }),
        };
      }
      return { ok: true, json: async () => ({ observations: [] }) };
    };

    sandbox.state.sessions.items = [
      {
        id: "source-session",
        agentId: "Codex",
        cwd: "/Users/ppio/project",
        model: "gpt-test",
        tags: ["debug", "viewer"],
        startedAt: "2026-06-11T08:00:00Z",
        endedAt: "2026-06-11T08:05:00Z",
        embeddedObservations: [
          {
            id: "obs-1",
            type: "command_run",
            title: "Bash",
            timestamp: "2026-06-11T08:01:00Z",
            narrative: "npm test passed",
            files: ["src/viewer/index.html"],
          },
        ],
      },
    ];
    sandbox.state.sessions.selectedId = "source-session";

    await sandbox.renderSessionDetail();

    const detail = getElement("session-detail").innerHTML;
    expect(detail).not.toContain("操作概览");
    expect(detail).not.toContain("活动拆解");
    expect(detail).toContain("来源信息");
    expect(detail).toContain("Agent:");
    expect(detail).toContain("Codex");
    expect(detail).toContain("path:");
    expect(detail).toContain("/Users/ppio/project");
    expect(detail).not.toContain("id:");
    expect(detail).not.toContain("started:");
    expect(detail).not.toContain("ended:");
    expect(detail).not.toContain("model:");
    expect(detail).not.toContain("tags:");
    expect(detail).not.toContain("gpt-test");
    expect(detail).not.toContain("debug");
  });

  it("keeps session detail stable when highlights are empty or unavailable", async () => {
    const { sandbox, getElement } = loadViewerSandbox();
    sandbox.state.sessions.items = [
      {
        id: "empty-session",
        startedAt: "2026-06-11T08:00:00Z",
        embeddedObservations: [],
      },
      {
        id: "failed-session",
        startedAt: "2026-06-11T08:10:00Z",
        embeddedObservations: [],
      },
    ];
    sandbox.fetch = async (input: unknown) => {
      const url = String(input);
      if (url.includes("session/highlights") && url.includes("empty-session")) {
        return {
          ok: true,
          json: async () => ({ success: true, highlights: [] }),
        };
      }
      if (url.includes("session/highlights") && url.includes("failed-session")) {
        return { ok: false, json: async () => ({}) };
      }
      return { ok: true, json: async () => ({ observations: [] }) };
    };

    sandbox.state.sessions.selectedId = "empty-session";
    await sandbox.renderSessionDetail();
    expect(getElement("session-detail").innerHTML).toContain("暂无会话重点");

    sandbox.state.sessions.selectedId = "failed-session";
    await sandbox.renderSessionDetail();
    expect(getElement("session-detail").innerHTML).toContain("会话重点暂不可用");
  });

  it("refreshes cached highlights when an active session changes", async () => {
    const { sandbox } = loadViewerSandbox();
    const highlightUrls: string[] = [];
    sandbox.fetch = async (input: unknown) => {
      const url = String(input);
      if (url.includes("session/highlights")) {
        highlightUrls.push(url);
        return {
          ok: true,
          json: async () => ({
            success: true,
            highlights: [
              {
                id: `goal-${highlightUrls.length}`,
                sessionId: "active-session",
                category: "goal",
                title: "Initial user goal",
                summary: `版本 ${highlightUrls.length}`,
                timestamp: "2026-06-11T08:00:00Z",
                files: [],
                importance: 9,
                confidence: 0.8,
              },
            ],
          }),
        };
      }
      return { ok: true, json: async () => ({ observations: [] }) };
    };

    sandbox.state.sessions.items = [
      {
        id: "active-session",
        status: "active",
        observationCount: 1,
        updatedAt: "2026-06-11T08:00:00Z",
        startedAt: "2026-06-11T08:00:00Z",
        embeddedObservations: [],
      },
    ];
    sandbox.state.sessions.selectedId = "active-session";
    await sandbox.renderSessionDetail();

    sandbox.state.sessions.items = [
      {
        id: "active-session",
        status: "active",
        observationCount: 2,
        updatedAt: "2026-06-11T08:01:00Z",
        startedAt: "2026-06-11T08:00:00Z",
        embeddedObservations: [],
      },
    ];
    await sandbox.renderSessionDetail();

    expect(highlightUrls).toHaveLength(2);
  });

  it("toggles session highlights and full process sections independently per session", async () => {
    const { sandbox, getElement, dispatchDocumentClick } = loadViewerSandbox();
    sandbox.fetch = async (input: unknown) => {
      const url = String(input);
      if (url.includes("session/highlights")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            highlights: [
              {
                id: "goal-1",
                sessionId: "session-a",
                category: "goal",
                title: "Initial user goal",
                summary: "用户可见的目标文字",
                timestamp: "2026-06-11T08:00:00Z",
                files: [],
                importance: 9,
                confidence: 0.8,
              },
            ],
          }),
        };
      }
      return { ok: true, json: async () => ({ observations: [] }) };
    };
    sandbox.state.sessions.items = [
      {
        id: "session-a",
        startedAt: "2026-06-11T08:00:00Z",
        embeddedObservations: [
          {
            id: "obs-a",
            type: "command_run",
            title: "Process detail",
            timestamp: "2026-06-11T08:00:00Z",
            narrative: "完整过程里的观察内容",
          },
        ],
      },
      {
        id: "session-b",
        startedAt: "2026-06-11T09:00:00Z",
        embeddedObservations: [
          {
            id: "obs-b",
            type: "command_run",
            title: "Process detail",
            timestamp: "2026-06-11T09:00:00Z",
            narrative: "另一个会话的完整过程",
          },
        ],
      },
    ];
    sandbox.state.sessions.selectedId = "session-a";
    await sandbox.renderSessionDetail();

    let detail = getElement("session-detail").innerHTML;
    expect(detail).toContain('data-section="highlights"');
    expect(detail).toContain('aria-expanded="true"');
    expect(detail).toContain("用户可见的目标文字");
    expect(detail).toContain('data-section="process"');
    expect(detail).toContain('aria-expanded="false"');
    expect(detail).not.toContain("完整过程里的观察内容");

    const toggle = (section: string) => {
      const target = Object.create(sandbox.Element.prototype);
      target.getAttribute = (name: string) => {
        if (name === "data-action") return "toggle-session-detail-section";
        if (name === "data-section") return section;
        if (name === "data-session-id") return sandbox.state.sessions.selectedId;
        return null;
      };
      target.closest = (selector: string) =>
        selector === "[data-action]" || selector === '[data-action="toggle-session-detail-section"]' ? target : null;
      dispatchDocumentClick(target);
    };

    toggle("highlights");
    await Promise.resolve();
    detail = getElement("session-detail").innerHTML;
    expect(detail).toContain('data-section="highlights"');
    expect(detail).toContain('aria-expanded="false"');
    expect(detail).not.toContain("用户可见的目标文字");

    toggle("highlights");
    await Promise.resolve();
    detail = getElement("session-detail").innerHTML;
    expect(detail).toContain('data-section="highlights"');
    expect(detail).toContain('aria-expanded="true"');
    expect(detail).toContain("用户可见的目标文字");

    toggle("process");
    await Promise.resolve();
    detail = getElement("session-detail").innerHTML;
    expect(detail).toContain('data-section="process"');
    expect(detail).toContain('aria-expanded="true"');
    expect(detail).toContain("完整过程里的观察内容");

    sandbox.state.sessions.selectedId = "session-b";
    await sandbox.renderSessionDetail();
    detail = getElement("session-detail").innerHTML;
    expect(detail).toContain('data-section="highlights"');
    expect(detail).toContain('aria-expanded="true"');
    expect(detail).toContain('data-section="process"');
    expect(detail).toContain('aria-expanded="false"');
    expect(detail).not.toContain("另一个会话的完整过程");
  });

  it("marks open session detail stale instead of replacing it during automatic refreshes", async () => {
    const { sandbox, getElement } = loadViewerSandbox();
    const view = getElement("view-sessions");
    let sessionRequests = 0;
    sandbox.fetch = async (input: unknown) => {
      const url = String(input);
      if (url.includes("/sessions")) {
        sessionRequests++;
        return {
          ok: true,
          json: async () => ({
            sessions: [
              {
                id: "stable-session",
                startedAt: "2026-06-11T08:00:00Z",
                updatedAt: "2026-06-11T08:00:00Z",
                observationCount: 1,
                embeddedObservations: [
                  {
                    id: "obs-stable",
                    type: "conversation",
                    timestamp: "2026-06-11T08:00:00Z",
                    narrative: "用户正在阅读的详情",
                  },
                ],
              },
            ],
          }),
        };
      }
      if (url.includes("session/highlights")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            highlights: [
              {
                id: "goal-1",
                sessionId: "stable-session",
                category: "goal",
                title: "Initial user goal",
                summary: "用户正在阅读的重点",
                files: [],
                importance: 9,
                confidence: 0.8,
              },
            ],
          }),
        };
      }
      return { ok: true, json: async () => ({ items: [], observations: [] }) };
    };

    await sandbox.loadSessions({ showLoading: true, reason: "manual" });
    sandbox.state.sessions.selectedId = "stable-session";
    await sandbox.renderSessionDetail();
    view.innerHTML = view.innerHTML.replace("历史会话", "历史会话");
    const before = view.innerHTML;

    sandbox.state.activeTab = "sessions";
    sandbox.refreshActiveTab("timer");
    await flushPromises(12);

    expect(sessionRequests).toBe(1);
    expect(sandbox.state.sessions.stale).toBe(true);
    expect(getElement("sessions-stale-notice").innerHTML).toContain("有新记录");
    expect(view.innerHTML).toBe(before);
    expect(view.innerHTML).not.toContain("加载会话中");

    sandbox.routeWsMessage({
      observation: {
        id: "obs-new",
        sessionId: "stable-session",
        timestamp: "2026-06-11T08:01:00Z",
      },
    });
    await flushPromises();

    expect(sessionRequests).toBe(1);
    expect(sandbox.state.sessions.stale).toBe(true);
    expect(view.innerHTML).toBe(before);
    expect(getElement("sessions-stale-notice").innerHTML).toContain("有新记录");
    expect(view.innerHTML).not.toContain("加载会话中");
  });

  it("keeps the sessions list visible while websocket refreshes reload it in the background", async () => {
    const { sandbox, getElement } = loadViewerSandbox();
    const view = getElement("view-sessions");
    let sessionRequests = 0;
    sandbox.fetch = async (input: unknown) => {
      const url = String(input);
      if (url.includes("/sessions")) {
        sessionRequests++;
        return {
          ok: true,
          json: async () => ({
            sessions: [
              {
                id: `list-session-${sessionRequests}`,
                project: "AgentMemory- Session",
                cwd: "/Users/ppio/project",
                startedAt: "2026-06-11T08:00:00Z",
                updatedAt: `2026-06-11T08:0${sessionRequests}:00Z`,
                observationCount: sessionRequests,
              },
            ],
          }),
        };
      }
      return { ok: true, json: async () => ({ items: [], observations: [] }) };
    };

    await sandbox.loadSessions({ showLoading: true, reason: "manual" });
    const before = view.innerHTML;

    sandbox.state.activeTab = "sessions";
    sandbox.routeWsMessage({
      observation: {
        id: "obs-list-new",
        sessionId: "list-session-1",
        timestamp: "2026-06-11T08:02:00Z",
      },
    });

    expect(sessionRequests).toBe(2);
    expect(view.innerHTML).toBe(before);
    expect(view.innerHTML).not.toContain("加载会话中");

    await flushPromises(12);

    expect(view.innerHTML).toContain("list-session-2");
    expect(view.innerHTML).not.toContain("加载会话中");
  });

  it("keeps the existing sessions list when background refresh cannot read sessions", async () => {
    const { sandbox, getElement } = loadViewerSandbox();
    const view = getElement("view-sessions");
    let failBackground = false;
    sandbox.fetch = async (input: unknown) => {
      const url = String(input);
      if (url.includes("/sessions")) {
        if (failBackground) return { ok: false, json: async () => ({}) };
        return {
          ok: true,
          json: async () => ({
            sessions: [
              {
                id: "stable-list-session",
                project: "AgentMemory- Session",
                cwd: "/Users/ppio/project",
                startedAt: "2026-06-11T08:00:00Z",
                updatedAt: "2026-06-11T08:00:00Z",
                observationCount: 1,
              },
            ],
          }),
        };
      }
      return { ok: false, json: async () => ({}) };
    };

    await sandbox.loadSessions({ showLoading: true, reason: "manual" });
    const before = view.innerHTML;
    failBackground = true;

    sandbox.state.activeTab = "sessions";
    await sandbox.loadSessions({ showLoading: false, reason: "ws" });
    await flushPromises(12);

    expect(sandbox.state.sessions.stale).toBe(true);
    expect(view.innerHTML).toBe(before);
    expect(view.innerHTML).toContain("stable-list-session");
    expect(view.innerHTML).not.toContain("暂无会话");
    expect(view.innerHTML).not.toContain("加载会话中");
  });

  it("does not let an in-flight background refresh replace a newly opened session detail", async () => {
    const { sandbox, getElement } = loadViewerSandbox();
    const view = getElement("view-sessions");
    let resolveSecondSessions: ((value: unknown) => void) | null = null;
    let sessionRequests = 0;
    sandbox.fetch = async (input: unknown) => {
      const url = String(input);
      if (url.includes("/sessions")) {
        sessionRequests++;
        if (sessionRequests === 2) {
          await new Promise((resolve) => {
            resolveSecondSessions = resolve;
          });
        }
        return {
          ok: true,
          json: async () => ({
            sessions: [
              {
                id: "race-session",
                project: "AgentMemory- Session",
                cwd: "/Users/ppio/project",
                startedAt: "2026-06-11T08:00:00Z",
                updatedAt: `2026-06-11T08:0${sessionRequests}:00Z`,
                observationCount: sessionRequests,
                embeddedObservations: [
                  {
                    id: "race-obs",
                    type: "conversation",
                    timestamp: "2026-06-11T08:00:00Z",
                    narrative: "用户正在阅读的详情",
                  },
                ],
              },
            ],
          }),
        };
      }
      if (url.includes("session/highlights")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            highlights: [
              {
                id: "goal-race",
                sessionId: "race-session",
                category: "goal",
                title: "阅读中的重点",
                summary: "用户正在阅读会话重点。",
                files: [],
                importance: 9,
                confidence: 0.8,
              },
            ],
          }),
        };
      }
      return { ok: true, json: async () => ({ items: [], observations: [] }) };
    };

    await sandbox.loadSessions({ showLoading: true, reason: "manual" });
    sandbox.state.activeTab = "sessions";
    const backgroundRefresh = sandbox.loadSessions({ showLoading: false, reason: "ws" });
    await flushPromises(4);

    sandbox.state.sessions.selectedId = "race-session";
    sandbox.renderSessions();
    await sandbox.renderSessionDetail();
    const listBeforeRefreshSettles = view.innerHTML;
    const detailBeforeRefreshSettles = getElement("session-detail").innerHTML;

    expect(detailBeforeRefreshSettles).toContain("会话重点");
    expect(detailBeforeRefreshSettles).toContain("用户正在阅读会话重点");

    resolveSecondSessions?.(undefined);
    await backgroundRefresh;
    await flushPromises(12);

    expect(sandbox.state.sessions.stale).toBe(true);
    expect(view.innerHTML).toBe(listBeforeRefreshSettles);
    expect(getElement("session-detail").innerHTML).toBe(detailBeforeRefreshSettles);
    expect(getElement("session-detail").innerHTML).toContain("用户正在阅读会话重点");
    expect(view.innerHTML).not.toContain("加载会话中");
  });

  it("manually refreshes stale sessions and clears the stale marker", async () => {
    const { sandbox, getElement } = loadViewerSandbox();
    let sessionRequests = 0;
    sandbox.fetch = async (input: unknown) => {
      const url = String(input);
      if (url.includes("/sessions")) {
        sessionRequests++;
        return {
          ok: true,
          json: async () => ({
            sessions: [
              {
                id: "manual-session",
                startedAt: "2026-06-11T08:00:00Z",
                updatedAt: `2026-06-11T08:0${sessionRequests}:00Z`,
                observationCount: sessionRequests,
                embeddedObservations: [],
              },
            ],
          }),
        };
      }
      if (url.includes("session/highlights")) {
        return { ok: true, json: async () => ({ success: true, highlights: [] }) };
      }
      return { ok: true, json: async () => ({ items: [], observations: [] }) };
    };

    await sandbox.loadSessions({ showLoading: true, reason: "manual" });
    sandbox.state.sessions.selectedId = "manual-session";
    sandbox.state.sessions.stale = true;
    sandbox.renderSessions();
    expect(getElement("view-sessions").innerHTML).toContain("有新记录");

    await sandbox.loadSessions({ showLoading: true, reason: "manual" });
    await flushPromises();

    expect(sessionRequests).toBe(2);
    expect(sandbox.state.sessions.stale).toBe(false);
  });

  it("toggles session detail sections from cache without fetching or showing loading", async () => {
    const { sandbox, getElement, dispatchDocumentClick } = loadViewerSandbox();
    const urls: string[] = [];
    sandbox.fetch = async (input: unknown) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("session/highlights")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            highlights: [
              {
                id: "goal-cache",
                sessionId: "cache-session",
                category: "goal",
                title: "Initial user goal",
                summary: "缓存中的重点",
                files: [],
                importance: 9,
                confidence: 0.8,
              },
            ],
          }),
        };
      }
      return { ok: true, json: async () => ({ observations: [] }) };
    };
    sandbox.state.sessions.items = [
      {
        id: "cache-session",
        startedAt: "2026-06-11T08:00:00Z",
        embeddedObservations: [
          {
            id: "obs-cache",
            type: "conversation",
            title: "过程标题",
            timestamp: "2026-06-11T08:00:00Z",
            narrative: "缓存中的完整过程",
          },
        ],
      },
    ];
    sandbox.state.sessions.selectedId = "cache-session";
    await sandbox.renderSessionDetail();
    const fetchCountAfterFirstRender = urls.length;

    const toggle = (section: string) => {
      const target = Object.create(sandbox.Element.prototype);
      target.getAttribute = (name: string) => {
        if (name === "data-action") return "toggle-session-detail-section";
        if (name === "data-section") return section;
        if (name === "data-session-id") return "cache-session";
        return null;
      };
      target.closest = (selector: string) => (selector === "[data-action]" ? target : null);
      dispatchDocumentClick(target);
    };

    toggle("process");
    await Promise.resolve();

    const detail = getElement("session-detail").innerHTML;
    expect(urls).toHaveLength(fetchCountAfterFirstRender);
    expect(detail).toContain("缓存中的完整过程");
    expect(detail).not.toContain("加载会话详情中");
  });
});
