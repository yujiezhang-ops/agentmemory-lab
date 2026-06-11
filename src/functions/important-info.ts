import type {
  CompressedObservation,
  Session,
  SessionHighlight,
  SessionHighlightCategory,
  SessionSummary,
} from "../types.js";

export interface ImportantInfoCandidate {
  id: string;
  sessionId: string;
  category: ImportantInfoCategory;
  title: string;
  text: string;
  timestamp?: string;
  sourceObservationId: string;
  files: string[];
  toolName?: string;
  importance: number;
  confidence: number;
}

export type ImportantInfoCategory =
  | SessionHighlightCategory
  | "decision"
  | "lesson";

export interface ImportantInfoResult {
  summary: SessionSummary;
  candidates: ImportantInfoCandidate[];
  coverage: { llmUsed: false };
  stats: {
    fileCount: number;
    toolCount: number;
  };
}

const CATEGORY_ORDER: ImportantInfoCategory[] = [
  "goal",
  "agent_output",
  "decision",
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
  "lesson",
];

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "into",
  "when",
  "then",
  "were",
  "was",
  "are",
  "run",
  "ran",
  "tests",
  "passed",
  "failed",
  "command",
  "session",
  "summary",
  "agent",
  "memory",
]);

function normalizeText(value: string | undefined): string {
  return String(value || "").replace(/\s+/g, " ").trim();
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

function importantTextPart(value: string | undefined): string {
  const text = normalizeText(value);
  if (!text || isJsonShaped(text)) return "";
  return text;
}

function truncate(value: string, max = 240): string {
  const text = normalizeText(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function dedupeKey(category: string, text: string): string {
  return `${category}:${normalizeText(text).toLowerCase()}`;
}

function categoryIndex(category: ImportantInfoCategory): number {
  const index = CATEGORY_ORDER.indexOf(category);
  return index === -1 ? CATEGORY_ORDER.length : index;
}

function candidateText(obs: CompressedObservation): string {
  return normalizeText(
    [
      importantTextPart(obs.title),
      importantTextPart(obs.subtitle),
      importantTextPart(obs.narrative),
      ...(Array.isArray(obs.facts) ? obs.facts.map(importantTextPart) : []),
    ]
      .filter(Boolean)
      .join(" | "),
  );
}

function sourceWeight(obs: CompressedObservation): number {
  switch (obs.type) {
    case "error":
      return 2.2;
    case "file_edit":
    case "file_write":
      return 1.8;
    case "decision":
      return 1.7;
    case "task":
      return 1.5;
    case "command_run":
      return 1.3;
    case "conversation":
      return 1.1;
    default:
      return 1;
  }
}

function isReadOnlySource(obs: CompressedObservation): boolean {
  return obs.type === "file_read" || obs.type === "search" || obs.type === "web_fetch";
}

function commandText(obs: CompressedObservation, text: string): string {
  return normalizeText([obs.title, obs.subtitle, text].filter(Boolean).join(" | "));
}

function isCommandFailure(obs: CompressedObservation, text: string): boolean {
  if (obs.type !== "command_run") return false;
  const command = commandText(obs, text);
  return /\b(command failed|exit code [1-9]\d*|exited with code [1-9]\d*|failed with exit)\b/i.test(command);
}

function isCommandValidation(obs: CompressedObservation, text: string): boolean {
  if (obs.type !== "command_run") return false;
  const command = commandText(obs, text);
  const title = normalizeText(obs.title || "");
  const subtitle = normalizeText(obs.subtitle || "");
  const hasCommandContext =
    /\b(npm|pnpm|yarn|vitest|jest|test|build|check|tsc|lint)\b/i.test(title) ||
    /\b(command|npm|pnpm|yarn|vitest|jest|test|build|check|tsc|lint)\b/i.test(subtitle) ||
    /\b(npm|pnpm|yarn|vitest|jest|test|build|check|tsc|lint)\b/i.test(command);
  if (!hasCommandContext) return false;
  return /\b(pass|passed|green|success|succeeded|0 failed)\b/i.test(command) ||
    /验证通过|构建成功|测试通过/.test(command);
}

function recencyScore(index: number, total: number): number {
  if (total <= 1) return 0.5;
  return index / (total - 1);
}

function explicitCategory(obs: CompressedObservation, text: string): ImportantInfoCategory | null {
  const lower = text.toLowerCase();
  if (isReadOnlySource(obs)) return null;
  if (obs.type === "decision" || /\b(decision|decided|chose)\b/i.test(text) || /决定|选择/.test(text)) {
    return "decision";
  }
  if (
    obs.type === "error" ||
    isCommandFailure(obs, text)
  ) {
    return "failure";
  }
  if (
    /\b(todo|fixme)\b/i.test(text) ||
    /待办/.test(text)
  ) {
    return "todo";
  }
  if (
    /\b(next step|follow up|follow-up)\b/i.test(text) ||
    /下一步|需要|后续|继续|补一个|修复/.test(text)
  ) {
    return "follow_up";
  }
  if (
    isCommandValidation(obs, text)
  ) {
    return "validation";
  }
  if (obs.type === "file_edit" || obs.type === "file_write") return "file";
  if (/lesson|learned|经验|教训/.test(lower)) return "lesson";
  return null;
}

function titleFor(category: ImportantInfoCategory, obs: CompressedObservation, text: string): string {
  if (category === "decision") return "决策";
  if (category === "failure") return "失败: " + truncate(obs.title || text, 80);
  if (category === "validation") return "验证: " + truncate(obs.title || text, 80);
  if (category === "file") return "文件变更";
  if (category === "todo") return "待办";
  if (category === "follow_up") return "后续";
  if (category === "lesson") return "经验候选";
  return truncate(obs.title || text, 80);
}

function extractFilesFromText(text: string): string[] {
  const matches = text.match(
    /(?:^|[\s("'`])((?:[\w.-]+\/)+[\w.@-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|css|html|yaml|yml|py|rs|go|java|kt|swift|sh|sql))/g,
  ) || [];
  return matches
    .map((match) => match.replace(/^[\s("'`]+/, "").trim())
    .filter(Boolean);
}

function unique(values: string[], limit = 20): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const trimmed = normalizeText(value);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= limit) break;
  }
  return out;
}

function conceptsFromFiles(files: string[]): string[] {
  return files.flatMap((file) =>
    file
      .split(/[/.\\_-]+/)
      .map((part) => part.toLowerCase())
      .filter((part) => part.length >= 3 && !STOP_WORDS.has(part)),
  );
}

function conceptsFromText(text: string): string[] {
  return (text.toLowerCase().match(/[a-z][a-z0-9-]{2,}/g) || []).filter(
    (token) => !STOP_WORDS.has(token) && !/^\d+$/.test(token),
  );
}

function scoreTerms(values: string[]): string[] {
  const counts = new Map<string, number>();
  for (const value of values) {
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([value]) => value);
}

function buildNarrative(candidates: ImportantInfoCandidate[]): string {
  const selected = candidates
    .filter((c) => ["todo", "follow_up", "failure", "validation", "file"].includes(c.category))
    .slice(0, 5)
    .map((c) => c.text);
  if (selected.length > 0) return truncate(selected.join(" "), 700);
  return "No explicit important information was extracted from this session.";
}

function buildTitle(session: Session, candidates: ImportantInfoCandidate[]): string {
  const first = normalizeText(session.firstPrompt || session.summary);
  if (first) return truncate(first, 100);
  const top = candidates[0];
  if (top) return truncate(top.text, 100);
  return `Session ${session.id}`;
}

function buildDecisionList(observations: CompressedObservation[], candidates: ImportantInfoCandidate[]): string[] {
  const decisions = observations
    .filter((obs) => obs.type === "decision")
    .map((obs) => truncate(candidateText(obs), 180));
  const explicit = candidates
    .filter((c) => /decid|decision|chose|选择|决定/.test(c.text.toLowerCase()))
    .map((c) => truncate(c.text, 180));
  return unique([...decisions, ...explicit], 12);
}

function toCandidate(
  sessionId: string,
  obs: CompressedObservation,
  category: ImportantInfoCategory,
  text: string,
  score: number,
): ImportantInfoCandidate {
  const files = unique([...(obs.files || []), ...extractFilesFromText(text)], 12);
  return {
    id: `${category}_${obs.id}`,
    sessionId,
    category,
    title: titleFor(category, obs, text),
    text: truncate(text),
    timestamp: obs.timestamp,
    sourceObservationId: obs.id,
    files,
    toolName: obs.title,
    importance: Math.max(1, Math.min(10, Math.round(score))),
    confidence: Math.max(0.3, Math.min(0.95, 0.45 + score / 20)),
  };
}

function dedupeCandidates(candidates: ImportantInfoCandidate[]): ImportantInfoCandidate[] {
  const byKey = new Map<string, ImportantInfoCandidate>();
  for (const candidate of candidates) {
    const key = dedupeKey(candidate.category, candidate.text);
    const existing = byKey.get(key);
    if (
      !existing ||
      candidate.importance > existing.importance ||
      (candidate.importance === existing.importance &&
        (candidate.timestamp || "").localeCompare(existing.timestamp || "") > 0)
    ) {
      byKey.set(key, candidate);
    }
  }
  return [...byKey.values()].sort((a, b) => {
    const categoryDiff = categoryIndex(a.category) - categoryIndex(b.category);
    if (categoryDiff !== 0) return categoryDiff;
    const importanceDiff = b.importance - a.importance;
    if (importanceDiff !== 0) return importanceDiff;
    return (b.timestamp || "").localeCompare(a.timestamp || "");
  });
}

export function extractImportantInfo(
  session: Session,
  observations: CompressedObservation[],
): ImportantInfoResult {
  const sorted = [...observations].sort((a, b) => (a.timestamp || "").localeCompare(b.timestamp || ""));
  const candidates: ImportantInfoCandidate[] = [];
  const allFiles: string[] = [];
  const allConcepts: string[] = [];
  const toolNames = new Set<string>();

  sorted.forEach((obs, index) => {
    const text = candidateText(obs);
    const files = unique([...(obs.files || []), ...extractFilesFromText(text)], 20);
    allFiles.push(...files);
    allConcepts.push(...(obs.concepts || []), ...conceptsFromFiles(files), ...conceptsFromText(text));
    if (obs.title && obs.type !== "conversation") toolNames.add(obs.title);
    const category = explicitCategory(obs, text);
    if (!category || !text) return;
    const score = (obs.importance || 5) + sourceWeight(obs) + recencyScore(index, sorted.length) * 1.5;
    candidates.push(toCandidate(session.id, obs, category, text, score));
  });

  const deduped = dedupeCandidates(candidates);
  const summary: SessionSummary = {
    sessionId: session.id,
    project: session.project,
    createdAt: new Date().toISOString(),
    title: buildTitle(session, deduped),
    narrative: buildNarrative(deduped),
    keyDecisions: buildDecisionList(sorted, deduped),
    filesModified: unique(allFiles, 30),
    concepts: unique(scoreTerms(allConcepts), 20),
    observationCount: sorted.length,
  };

  return {
    summary,
    candidates: deduped,
    coverage: { llmUsed: false },
    stats: {
      fileCount: summary.filesModified.length,
      toolCount: toolNames.size,
    },
  };
}

export function importantCandidateToHighlight(candidate: ImportantInfoCandidate): SessionHighlight {
  if (!isHighlightCandidate(candidate)) {
    throw new Error(`unsupported_highlight_candidate: ${candidate.category}`);
  }
  return {
    id: candidate.id,
    sessionId: candidate.sessionId,
    category: candidate.category,
    title: candidate.title,
    summary: candidate.text,
    timestamp: candidate.timestamp,
    sourceObservationId: candidate.sourceObservationId,
    evidence: candidate.text,
    files: candidate.files,
    toolName: candidate.toolName,
    importance: candidate.importance,
    confidence: candidate.confidence,
  };
}

export function isHighlightCandidate(
  candidate: ImportantInfoCandidate,
): candidate is ImportantInfoCandidate & { category: SessionHighlightCategory } {
  return CATEGORY_ORDER.includes(candidate.category) &&
    candidate.category !== "decision" &&
    candidate.category !== "lesson";
}
