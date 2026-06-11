import type { ISdk } from "iii-sdk";
import type {
  CompressedObservation,
  RawObservation,
  Session,
  SessionHighlight,
  SessionHighlightCategory,
  SessionHighlightsError,
  SessionHighlightsView,
} from "../types.js";
import { KV } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";

type ObservationRow = CompressedObservation | RawObservation;

const CATEGORY_ORDER: SessionHighlightCategory[] = [
  "goal",
  "agent_output",
  "failure",
  "validation",
  "command",
  "mcp",
  "tool",
  "file",
  "artifact",
  "skill",
  "todo",
  "follow_up",
];

function isRawObservation(row: ObservationRow): row is RawObservation {
  return "hookType" in row && typeof row.hookType === "string";
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncate(value: string, max = 240): string {
  const text = normalizeText(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function dialogueTitleFromText(text: string): string {
  const clean = normalizeText(text)
    .replace(/^(Agent output|Assistant response|User prompt|用户输入|Agent 回复)[:：]\s*/i, "")
    .trim();
  if (!clean) return "会话重点";
  const issueMatch = clean.match(/^(会话重点展示中).{0,12}?(问题)/u);
  if (issueMatch) return `${issueMatch[1]}的${issueMatch[2]}`;
  const preferred = clean.match(/^(.{4,24}?)[，。！？：:\n]/u);
  if (preferred?.[1]) return preferred[1].trim();
  const fallback = clean.slice(0, 24).trim();
  return fallback || "会话重点";
}

function categoryCounts(): Record<SessionHighlightCategory, number> {
  return Object.fromEntries(CATEGORY_ORDER.map((category) => [category, 0])) as Record<
    SessionHighlightCategory,
    number
  >;
}

const PURE_TOOL_TRACE_TOKENS = new Set([
  "command",
  "toolinput",
  "tooloutput",
  "function_id",
  "apply_patch",
  "exec_command",
]);

function dedupeText(value: string): string {
  return normalizeText(value).toLowerCase();
}

function isJsonShaped(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

function isToolTraceText(text: string): boolean {
  const normalized = normalizeText(text);
  if (!normalized) return true;
  if (isJsonShaped(normalized)) return true;
  return isPureToolTraceText(normalized) || startsWithStructuredToolTrace(normalized);
}

function isToolTraceToken(token: string): boolean {
  return PURE_TOOL_TRACE_TOKENS.has(token) ||
    token.startsWith("memory_") ||
    token.startsWith("agentmemory_memory_");
}

function isPureToolTraceText(text: string): boolean {
  if (/[\u4e00-\u9fff]/u.test(text)) return false;
  const tokens = text.toLowerCase().match(/[a-z0-9_:.-]+/g) || [];
  return tokens.length > 0 && tokens.every(isToolTraceToken);
}

function hasNaturalLanguage(text: string): boolean {
  return /[A-Za-z\u4e00-\u9fff]/u.test(text) && !isPureToolTraceText(text);
}

function firstStructuredToolTraceIndex(text: string): number {
  const lower = text.toLowerCase();
  const patterns = [
    /"command"\s*:/i,
    /\btoolinput\b\s*[:={]/i,
    /\btooloutput\b\s*[:={]/i,
    /\bfunction_id\b\s*[:=]/i,
    /\bmemory_[a-z0-9_.:-]*\b\s*[:={]/i,
    /\bagentmemory_memory_[a-z0-9_.:-]*\b\s*[:={]/i,
  ];
  return patterns.reduce((earliest, pattern) => {
    const match = pattern.exec(lower);
    const index = match?.index ?? -1;
    if (index === -1) return earliest;
    return earliest === -1 ? index : Math.min(earliest, index);
  }, -1);
}

function startsWithStructuredToolTrace(text: string): boolean {
  const index = firstStructuredToolTraceIndex(text);
  if (index === -1) return false;
  return !hasNaturalLanguage(text.slice(0, index));
}

function cleanDialogueText(text: string): string {
  const cleanedLines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => {
      const normalized = normalizeText(line);
      if (!normalized || isJsonShaped(normalized)) return "";
      if (isPureToolTraceText(normalized)) return "";
      const traceIndex = firstStructuredToolTraceIndex(normalized);
      if (traceIndex === -1) return normalized;
      const prefix = normalizeText(normalized.slice(0, traceIndex));
      return hasNaturalLanguage(prefix) ? prefix : "";
    })
    .filter((line) => line && !isToolTraceText(line));
  const cleaned = normalizeText(cleanedLines.join(" "));
  return cleaned && !isToolTraceText(cleaned) ? cleaned : "";
}

function addHighlight(
  highlights: SessionHighlight[],
  row: ObservationRow | null,
  category: "goal" | "agent_output",
  title: string,
  summary: string,
  opts: { sessionId: string; importance?: number; confidence?: number },
): void {
  const cleanSummary = truncate(cleanDialogueText(summary));
  if (!cleanSummary) return;
  const cleanTitle = dialogueTitleFromText(cleanSummary);
  const key = `${category}:${dedupeText(cleanSummary)}`;
  if (highlights.some((h) => `${h.category}:${dedupeText(h.summary)}` === key)) return;
  const sourceObservationId = row?.id;
  const timestamp = row?.timestamp;
  highlights.push({
    id: `${category}_${sourceObservationId || "session"}`,
    sessionId: opts.sessionId,
    category,
    title: cleanTitle || truncate(title, 120),
    summary: cleanSummary,
    ...(timestamp ? { timestamp } : {}),
    ...(sourceObservationId ? { sourceObservationId } : {}),
    files: [],
    importance: opts.importance ?? 7,
    confidence: opts.confidence ?? 0.6,
  });
}

function compressedConversationText(row: CompressedObservation): string {
  return normalizeText([row.narrative, row.subtitle, ...(row.facts || [])].filter(Boolean).join(" | "));
}

function startsWithUserInstruction(text: string): boolean {
  const clean = normalizeText(text)
    .replace(/^#+\s*/, "")
    .trim();
  const lower = clean.toLowerCase();
  if (!clean) return false;
  if (/^(please implement|findings\b|p[0-3]\s*[:：]|审查结果|实施计划|plan addendum|构建下一步)/i.test(clean)) return true;
  if (/^(请|帮|把|对于|继续|审查|构建|分析|明确|增加|更新|修改|删除|移除|保留|不要|会话重点|前端|后端)/u.test(clean)) return true;
  return lower.startsWith("/goal") || lower.startsWith("user prompt");
}

function looksLikeAssistantPlan(text: string): boolean {
  return /^#\s+/u.test(text.trim()) &&
    /##\s*(summary|key changes|test plan|public api|assumptions)/i.test(text) &&
    /##\s*(key changes|test plan|public api)/i.test(text);
}

function looksLikeAssistantReply(text: string): boolean {
  const clean = text.trim();
  return /^(我会|我先|我已|已完成|下面是|这里是)/u.test(clean) ||
    /^(I will|I'll|Implemented|I've)\b/i.test(clean);
}

function isLikelyRoleLostAgentOutput(row: CompressedObservation, index: number): boolean {
  if (index <= 0) return false;
  const text = cleanDialogueText(compressedConversationText(row));
  if (!text || startsWithUserInstruction(text)) return false;
  return looksLikeAssistantReply(text) || looksLikeAssistantPlan(text);
}

function isAssistantConversation(row: CompressedObservation, index: number): boolean {
  return /\b(agent output|assistant response|assistant)\b/i.test(compressedConversationText(row)) ||
    isLikelyRoleLostAgentOutput(row, index);
}

function hasAssistantOutputs(rows: ObservationRow[]): boolean {
  return rows.some((row, index) => {
    if (isRawObservation(row)) {
      return typeof row.assistantResponse === "string" && Boolean(cleanDialogueText(row.assistantResponse));
    }
    return row.type === "conversation" &&
      isAssistantConversation(row, index) &&
      Boolean(cleanDialogueText(compressedConversationText(row)));
  });
}

function sortHighlights(highlights: SessionHighlight[]): void {
  highlights.sort((a, b) => {
    const categoryDiff = CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category);
    if (categoryDiff !== 0) return categoryDiff;
    const importanceDiff = b.importance - a.importance;
    if (importanceDiff !== 0) return importanceDiff;
    return (a.timestamp || "").localeCompare(b.timestamp || "");
  });
}

function bestAgentOutput(highlights: SessionHighlight[]): SessionHighlight | null {
  return highlights
    .filter((highlight) => highlight.category === "agent_output")
    .sort((a, b) => {
      const timestampDiff = (b.timestamp || "").localeCompare(a.timestamp || "");
      if (timestampDiff !== 0) return timestampDiff;
      return b.importance - a.importance;
    })[0] ?? null;
}

function limitHighlightsWithAgentGuarantee(
  highlights: SessionHighlight[],
  maxItems: number,
): SessionHighlight[] {
  const limited = highlights.slice(0, maxItems);
  if (maxItems < 2 || limited.some((highlight) => highlight.category === "agent_output")) {
    return limited;
  }
  const agent = bestAgentOutput(highlights);
  if (!agent) return limited;
  const replaceIndex = limited.findLastIndex((highlight) => highlight.category === "goal");
  if (replaceIndex === -1) return limited;
  limited.splice(replaceIndex, 1, agent);
  sortHighlights(limited);
  return limited;
}

function addConversationHighlights(
  highlights: SessionHighlight[],
  sessionId: string,
  row: ObservationRow,
  index: number,
): void {
  if (isRawObservation(row)) {
    if (typeof row.userPrompt === "string") {
      addHighlight(highlights, row, "goal", "", row.userPrompt, {
        sessionId,
        importance: 8,
        confidence: 0.65,
      });
    }
    if (typeof row.assistantResponse === "string") {
      addHighlight(highlights, row, "agent_output", "", row.assistantResponse, {
        sessionId,
        importance: 7,
        confidence: 0.65,
      });
    }
    return;
  }

  if (row.type !== "conversation") return;
  const text = compressedConversationText(row);
  if (isAssistantConversation(row, index)) {
    addHighlight(highlights, row, "agent_output", "", text, {
      sessionId,
      importance: row.importance || 7,
      confidence: row.confidence ?? 0.6,
    });
    return;
  }
  addHighlight(highlights, row, "goal", "", text, {
    sessionId,
    importance: row.importance || 7,
    confidence: row.confidence ?? 0.6,
  });
}

function buildHighlights(
  session: Session,
  rows: ObservationRow[],
  maxItems: number,
): SessionHighlightsView {
  const sorted = [...rows].sort((a, b) => (a.timestamp || "").localeCompare(b.timestamp || ""));
  const highlights: SessionHighlight[] = [];
  if (session.firstPrompt) {
    addHighlight(highlights, null, "goal", "", session.firstPrompt, {
      sessionId: session.id,
      importance: 9,
      confidence: 0.7,
    });
  }

  sorted.forEach((row, index) => {
    addConversationHighlights(highlights, session.id, row, index);
  });

  sortHighlights(highlights);
  const limited = limitHighlightsWithAgentGuarantee(highlights, maxItems);
  const counts = categoryCounts();
  for (const highlight of limited) counts[highlight.category] += 1;
  const assistantOutputs = hasAssistantOutputs(sorted);

  return {
    success: true,
    session,
    coverage: {
      llmUsed: false,
      hasAssistantOutputs: assistantOutputs,
      missingAssistantOutputs: !assistantOutputs,
      rawObservationCount: sorted.filter(isRawObservation).length,
      compressedObservationCount: sorted.filter((row) => !isRawObservation(row)).length,
    },
    stats: {
      observationCount: sorted.length,
      highlightCount: limited.length,
      categoryCounts: counts,
      fileCount: 0,
      toolCount: 0,
    },
    highlights: limited,
  };
}

export function registerSessionHighlightsFunction(sdk: ISdk, kv: StateKV): void {
  sdk.registerFunction(
    "mem::session-highlights",
    async (
      data: { sessionId?: string; maxItems?: number } | undefined,
    ): Promise<SessionHighlightsView | SessionHighlightsError> => {
      if (!data?.sessionId || typeof data.sessionId !== "string" || !data.sessionId.trim()) {
        return { success: false, error: "sessionId is required" };
      }
      const sessionId = data.sessionId.trim();
      const session = await kv.get<Session>(KV.sessions, sessionId);
      if (!session) return { success: false, error: "session_not_found" };
      const requestedMax = Number.isInteger(data.maxItems) ? data.maxItems as number : 40;
      const maxItems = Math.max(1, Math.min(200, requestedMax));
      const observations = await kv.list<ObservationRow>(KV.observations(sessionId));
      return buildHighlights(session, observations, maxItems);
    },
  );
}
