// ============================================================================
// Lane 3B: 0-Token Deterministic Task Brief Decomposition & Cycle Detection
// Pure code, 0 hidden LLM calls (Red Line 2).
// ============================================================================

import {
  deriveSessionTitle,
  type DecomposeDraftTask,
  type DecomposeTasksResponse,
  type TaskExecMode,
} from '@relay/shared';
import type { RelayDatabase } from '../db/database.js';
import type { SseHub } from '../sse.js';

const NUMBERED_ITEM_RE =
  /^\s*(?:(?:#|任务|步骤|Task\s*)?(\d+)[.)、:：]\s+|[-*•]\s+(?:\[[ xX]\]\s+)?)(.+)$/;

const ACCEPTANCE_LINE_RE =
  /^\s*(?:[-*•]\s+)?(?:\[[ xX]\]\s+|(?:验收(?:标准)?|AC|Acceptance)\s*[:：]\s*)(.+)$/i;

const DEP_CLAUSE_PATTERNS: RegExp[] = [
  /(?:依赖|前置(?:任务)?|需要先完成)\s*[:：]?\s*((?:#?(?:任务|步骤|draft_?|t)?\d+(?:\s*[,，、和与&]\s*)?)+)/gi,
  /在\s*((?:#?(?:任务|步骤|draft_?|t)?\d+(?:\s*[,，、和与&]\s*)?)+)\s*(?:完成)?之后/gi,
  /(?:depends\s+on|after|requires|blocked\s+by)\s*[:：]?\s*((?:#?(?:task\s*|step\s*|draft_?|t)?\d+(?:\s*(?:,|and|&)\s*)?)+)/gi,
];

const HIGH_PRIORITY_RE =
  /\b(p0|p1|urgent|critical|high|blocker)\b|紧急|高优(?:先级)?|阻塞/i;
const LOW_PRIORITY_RE =
  /\b(p3|low|optional|nice[- ]to[- ]have)\b|低优(?:先级)?|可选/i;

const RESEARCH_ONLY_RE =
  /(?:调研|调查|排查原因|分析方案|只读评估|\bresearch\b|\binvestigate\b|\bexplore\b)/i;
const WRITE_INTENT_RE =
  /(?:实现|新增|添加|修改|修复|重构|删除|编写|创建|更新|\bimplement\b|\badd\b|\bfix\b|\bupdate\b|\bcreate\b|\brefactor\b|\bwrite\b)/i;

const AMBIGUOUS_DECISION_RE =
  /[?？]|待定|不确定|二选一|或者选|还是用|\btbd\b|\bunclear\b|\bshould we\b|\bwhich one\b/i;

/**
 * Deterministic Kahn topological-sort cycle detection over draft task dependencies.
 * Returns `true` if a dependency cycle (including a self-loop) exists.
 */
export function detectDependencyCycles(
  drafts: ReadonlyArray<Pick<DecomposeDraftTask, 'tempId' | 'dependsOnTempIds'>>,
): boolean {
  const nodes = new Set<string>(drafts.map((d) => d.tempId));
  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();

  for (const id of nodes) {
    inDegree.set(id, 0);
    adjacency.set(id, []);
  }

  for (const draft of drafts) {
    const seenDeps = new Set<string>();
    for (const depId of draft.dependsOnTempIds) {
      if (!nodes.has(depId)) continue;
      if (depId === draft.tempId) {
        return true; // Direct self-loop
      }
      if (seenDeps.has(depId)) continue;
      seenDeps.add(depId);
      adjacency.get(depId)!.push(draft.tempId);
      inDegree.set(draft.tempId, (inDegree.get(draft.tempId) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  let visited = 0;
  while (queue.length > 0) {
    const current = queue.shift()!;
    visited += 1;
    for (const next of adjacency.get(current) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        queue.push(next);
      }
    }
  }

  return visited !== nodes.size;
}

function extractDependencyIndices(text: string): number[] {
  const found = new Set<number>();
  for (const pattern of DEP_CLAUSE_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const capture = match[1] ?? '';
      const nums = capture.match(/\d+/g);
      if (nums) {
        for (const n of nums) {
          const parsed = Number.parseInt(n, 10);
          if (Number.isInteger(parsed) && parsed > 0) {
            found.add(parsed);
          }
        }
      }
    }
  }
  return Array.from(found).sort((a, b) => a - b);
}

function inferPriority(text: string): 1 | 2 | 3 {
  if (HIGH_PRIORITY_RE.test(text)) return 1;
  if (LOW_PRIORITY_RE.test(text)) return 3;
  return 2;
}

function inferExecMode(text: string): TaskExecMode {
  if (RESEARCH_ONLY_RE.test(text) && !WRITE_INTENT_RE.test(text)) {
    return 'subagent';
  }
  return 'worktree';
}

function cleanTitleText(rawFirstLine: string): string {
  const stripped = rawFirstLine
    .replace(/\s*[（(](?:依赖|前置|after|depends\s+on|requires|blocked\s+by)[^)）]*[)）]/gi, '')
    .replace(/\s*(?:;|；|,|，)?\s*(?:依赖|前置|after|depends\s+on|requires|blocked\s+by)\s*[:：]?\s*(?:#?(?:task\s*|step\s*|任务|步骤|draft_?|t)?\d+(?:\s*[,，、和与&]\s*)?)+$/gi, '')
    .trim();
  return deriveSessionTitle(stripped || rawFirstLine, 72);
}

interface RawParsedBlock {
  explicitNumber?: number;
  lines: string[];
}

function splitBriefIntoBlocks(brief: string): RawParsedBlock[] {
  const normalized = brief.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  const rawLines = normalized.split('\n');
  const hasListMarkers = rawLines.some((l) => NUMBERED_ITEM_RE.test(l));

  if (hasListMarkers) {
    const blocks: RawParsedBlock[] = [];
    let current: RawParsedBlock | null = null;

    for (const line of rawLines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      const listMatch = NUMBERED_ITEM_RE.exec(line);
      const isIndentedSubItem = /^\s{2,}[-*•]\s+/.test(line) && current !== null;

      if (listMatch && !isIndentedSubItem) {
        const numStr = listMatch[1];
        const body = listMatch[2].trim();
        current = {
          explicitNumber: numStr ? Number.parseInt(numStr, 10) : undefined,
          lines: [body],
        };
        blocks.push(current);
      } else if (current) {
        current.lines.push(trimmed);
      } else {
        current = { lines: [trimmed] };
        blocks.push(current);
      }
    }
    return blocks;
  }

  // Split by blank-line paragraphs first; if single paragraph with multiple lines, split by line
  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (paragraphs.length > 1) {
    return paragraphs.map((p) => ({
      lines: p
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean),
    }));
  }

  const lines = rawLines.map((l) => l.trim()).filter(Boolean);
  if (lines.length > 1) {
    return lines.map((l) => ({ lines: [l] }));
  }

  return [{ lines: [normalized] }];
}

function evaluateClarification(
  title: string,
  fullText: string,
  isSingleVeryShortBrief: boolean,
): { needsClarification: boolean; clarificationQuestion?: string } {
  if (isSingleVeryShortBrief) {
    return {
      needsClarification: true,
      clarificationQuestion: `需求描述过于简短（「${title}」），请补充具体目标范围、涉及模块与验收标准？`,
    };
  }

  if (AMBIGUOUS_DECISION_RE.test(fullText)) {
    const questionSentence = fullText
      .split(/[\n。！!；;]/)
      .map((s) => s.trim())
      .find((s) => AMBIGUOUS_DECISION_RE.test(s));
    const question = questionSentence
      ? questionSentence.endsWith('?') || questionSentence.endsWith('？')
        ? questionSentence
        : `请确认「${title}」中的待决策点：${questionSentence}？`
      : `请明确「${title}」的具体实现方案与边界条件？`;
    return {
      needsClarification: true,
      clarificationQuestion: question,
    };
  }

  return { needsClarification: false };
}

/**
 * 0-Token deterministic parser converting a plain-text / markdown brief into
 * structured `DecomposeDraftTask[]` with dependency extraction and ambiguity flags.
 */
export function decomposeBriefDeterministic(brief: string): DecomposeDraftTask[] {
  const trimmedBrief = (brief ?? '').trim();
  if (!trimmedBrief) return [];

  const blocks = splitBriefIntoBlocks(trimmedBrief);
  const totalCount = blocks.length;

  // Map explicit numeric labels (e.g. 1, 2, 3) and 1-based positions to tempIds
  const numberToTempId = new Map<number, string>();
  blocks.forEach((block, idx) => {
    const tempId = `draft_${idx + 1}`;
    numberToTempId.set(idx + 1, tempId);
    if (block.explicitNumber !== undefined && !numberToTempId.has(block.explicitNumber)) {
      numberToTempId.set(block.explicitNumber, tempId);
    }
  });

  const isSingleVeryShortBrief = totalCount === 1 && trimmedBrief.length < 12;

  return blocks.map((block, idx) => {
    const tempId = `draft_${idx + 1}`;
    const firstLine = block.lines[0] ?? '';
    const fullText = block.lines.join('\n').trim();
    const title = cleanTitleText(firstLine);

    const acceptance: string[] = [];
    for (const line of block.lines.slice(1)) {
      const m = ACCEPTANCE_LINE_RE.exec(line);
      if (m && m[1]?.trim()) {
        acceptance.push(m[1].trim());
      }
    }

    const depIndices = extractDependencyIndices(fullText);
    const dependsOnTempIds: string[] = [];
    for (const depNum of depIndices) {
      const targetTempId = numberToTempId.get(depNum);
      if (targetTempId && !dependsOnTempIds.includes(targetTempId)) {
        dependsOnTempIds.push(targetTempId);
      }
    }

    const priority = inferPriority(fullText);
    const exec_mode = inferExecMode(fullText);
    const { needsClarification, clarificationQuestion } = evaluateClarification(
      title,
      fullText,
      isSingleVeryShortBrief,
    );

    return {
      tempId,
      title,
      description: fullText,
      acceptance,
      dependsOnTempIds,
      priority,
      exec_mode,
      ...(needsClarification
        ? {
            needsClarification: true,
            clarificationQuestion,
          }
        : {}),
    };
  });
}

/**
 * Full 0-Token decomposition workflow: parses drafts, runs dependency cycle detection,
 * and persists `needs_you(kind='question')` items for any ambiguous drafts.
 */
export function decomposeTasksWithClarifications(params: {
  db: RelayDatabase;
  sse: SseHub;
  projectId: string;
  sessionId?: string;
  brief: string;
}): DecomposeTasksResponse {
  const { db, sse, projectId, sessionId, brief } = params;
  const drafts = decomposeBriefDeterministic(brief);
  const hasCycle = detectDependencyCycles(drafts);

  let clarificationsCreated = 0;
  for (const draft of drafts) {
    if (!draft.needsClarification) continue;
    const item = db.createNeedsYou({
      session_id: sessionId?.trim() || `project:${projectId}`,
      task_id: null,
      kind: 'question',
      title: draft.clarificationQuestion || `请澄清任务需求：${draft.title}`,
      payload: {
        projectId,
        tempId: draft.tempId,
        draftTitle: draft.title,
        description: draft.description,
        question: draft.clarificationQuestion,
      },
    });
    sse.broadcast({ type: 'needs_you', data: item });
    clarificationsCreated += 1;
  }

  return {
    drafts,
    hasCycle,
    clarificationsCreated,
  };
}
