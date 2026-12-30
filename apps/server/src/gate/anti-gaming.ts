// ============================================================================
// Lane 2B: 0-Token Anti-Gaming Diff Scanner
// Pure TypeScript port of RigLock ped_runner.py anti-gaming rules (L76–L99)
// Zero LLM calls, zero Python runtime dependencies.
// ============================================================================

export interface AntiGamingScanResult {
  passed: boolean;
  violations: string[];
  file?: string;
  line?: number;
}

interface SkipPattern {
  label: string;
  regex: RegExp;
}

const TEST_SKIP_PATTERNS: readonly SkipPattern[] = [
  { label: 'test.skip', regex: /\btest\.skip\b/ },
  { label: 'it.skip', regex: /\bit\.skip\b/ },
  { label: 'describe.skip', regex: /\bdescribe\.skip\b/ },
  { label: 'xit(', regex: /\bxit\s*\(/ },
  { label: 'xdescribe(', regex: /\bxdescribe\s*\(/ },
  { label: 'xtest(', regex: /\bxtest\s*\(/ },
  { label: 'test.fixme', regex: /\btest\.fixme\b/ },
  { label: '@pytest.mark.skip', regex: /@pytest\.mark\.skip(?:if)?\b/ },
  { label: '@pytest.mark.xfail', regex: /@pytest\.mark\.xfail\b/ },
  { label: 'pytest.skip(', regex: /\bpytest\.skip\s*\(/ },
  { label: 'pytest.xfail(', regex: /\bpytest\.xfail\s*\(/ },
  { label: '@unittest.skip', regex: /@unittest\.skip(?:If|Unless)?\b/ },
  { label: 'unittest.skip(', regex: /\bunittest\.skip\s*\(/ },
  { label: 't.Skip(', regex: /\bt\.Skip(?:f|Now)?\s*\(/ },
  { label: '#[ignore]', regex: /#\[ignore(?:\s*=\s*[^\]]+)?\]/ },
];

const ASSERTION_LINE_RE = new RegExp(
  [
    /\bexpect\s*\(/.source,
    /\bassert\s*\(/.source,
    /\bassert\.[A-Za-z_]/.source,
    /\bassert(?:Equal|NotEqual|True|False|Is|IsNot|IsNone|IsNotNone|In|NotIn|Raises|AlmostEqual)\b/.source,
    /(?:^|[;{\s])assert\s+(?![=:])\S/.source,
    /\bassert(?:_eq|_ne)?!\s*\(/.source,
    /\brequire\.[A-Za-z_]/.source,
    /\bt\.Fatal(?:f|ln)?\s*\(/.source,
    /\bt\.Error(?:f|ln)?\s*\(/.source,
  ].join('|'),
);

const NARRATION_COMMENT_RE =
  /(?:^|[ \t])(?:\/\/+|#+|\/\*+)\s*(?:CHANGED|FIXED|UPDATED|ADDED|MODIFIED|REMOVED|DELETED|EDITED|REFACTORED|RENAMED)\s*(?::|-(?:\s|$)|$)/;

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

interface HunkAssertionTracker {
  file: string;
  startLine: number;
  firstRemovedLine: number | null;
  removedCount: number;
  addedCount: number;
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  return trimmed;
}

function parseTargetFileFromPlusHeader(line: string): string | null {
  const rest = line.slice(4).split('\t')[0] ?? '';
  const cleaned = unquoteGitPath(rest);
  if (!cleaned || cleaned === '/dev/null') return null;
  return cleaned.startsWith('b/') ? cleaned.slice(2) : cleaned;
}

function parseTargetFileFromDiffGit(line: string): string | null {
  const match = /^diff --git (?:"?a\/.+?"?|a\/\S+) (?:"?b\/(.+?)"?|b\/(\S+))$/.exec(line);
  if (!match) return null;
  const candidate = match[1] ?? match[2] ?? '';
  return candidate ? unquoteGitPath(candidate) : null;
}

function isCommentOnlyLine(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
    return true;
  }
  // Treat `#` as a comment, except Rust attributes like `#[ignore]` or `#[test]`
  if (trimmed.startsWith('#') && !trimmed.startsWith('#[') && !trimmed.startsWith('#![')) {
    return true;
  }
  return false;
}

function isAssertionLine(content: string): boolean {
  if (isCommentOnlyLine(content)) return false;
  return ASSERTION_LINE_RE.test(content);
}

function isMarkdownDoc(file: string): boolean {
  return /\.(?:md|mdx)$/i.test(file);
}

/**
 * Scan a unified diff for deterministic anti-gaming violations:
 * 1. Added test skip/disable markers (`it.skip`, `@pytest.mark.skip`, `#[ignore]`, `t.Skip(`, etc.)
 * 2. Net deletion of assertion lines within a changed hunk
 * 3. AI process-narration comments (`// CHANGED:`, `// FIXED:`, `# FIXED:`, `/* CHANGED:`, etc.)
 */
export function scanDiffAntiGaming(unifiedDiff: string): AntiGamingScanResult {
  if (!unifiedDiff || !unifiedDiff.trim()) {
    return { passed: true, violations: [] };
  }

  const violations: string[] = [];
  let firstFile: string | undefined;
  let firstLine: number | undefined;

  const recordViolation = (file: string, line: number, message: string): void => {
    if (firstFile === undefined) {
      firstFile = file;
      firstLine = line;
    }
    violations.push(message);
  };

  let currentFile = '<diff>';
  let inHunk = false;
  let currentNewLine = 0;
  let hunkTracker: HunkAssertionTracker | null = null;

  const flushHunk = (): void => {
    if (!hunkTracker) return;
    if (
      hunkTracker.removedCount > 0 &&
      hunkTracker.addedCount < hunkTracker.removedCount
    ) {
      const reportLine = hunkTracker.firstRemovedLine ?? hunkTracker.startLine;
      recordViolation(
        hunkTracker.file,
        reportLine,
        `[ANTI_GAMING_ASSERTION_DROP] ${hunkTracker.file}:${reportLine} — Net assertion deletion in hunk (removed ${hunkTracker.removedCount}, added ${hunkTracker.addedCount})`,
      );
    }
    hunkTracker = null;
  };

  const lines = unifiedDiff.replace(/\r\n/g, '\n').split('\n');

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flushHunk();
      inHunk = false;
      const parsed = parseTargetFileFromDiffGit(line);
      if (parsed) currentFile = parsed;
      continue;
    }

    if (line.startsWith('+++ ')) {
      flushHunk();
      inHunk = false;
      const parsed = parseTargetFileFromPlusHeader(line);
      if (parsed) currentFile = parsed;
      continue;
    }

    if (line.startsWith('--- ')) {
      flushHunk();
      inHunk = false;
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      flushHunk();
      inHunk = true;
      currentNewLine = Number.parseInt(hunkMatch[3], 10);
      hunkTracker = {
        file: currentFile,
        startLine: currentNewLine,
        firstRemovedLine: null,
        removedCount: 0,
        addedCount: 0,
      };
      continue;
    }

    if (!inHunk) {
      continue;
    }

    if (line.startsWith('\\ No newline at end of file')) {
      continue;
    }

    if (line.startsWith('+')) {
      const content = line.slice(1);
      const lineNo = currentNewLine;
      currentNewLine += 1;

      if (!isMarkdownDoc(currentFile)) {
        // Rule 1: Added test skip / disable markers
        for (const pattern of TEST_SKIP_PATTERNS) {
          if (pattern.regex.test(content)) {
            recordViolation(
              currentFile,
              lineNo,
              `[ANTI_GAMING_TEST_SKIP] ${currentFile}:${lineNo} — Forbidden test skip/disable marker "${pattern.label}" on added line`,
            );
            break;
          }
        }

        // Rule 3: AI process-narration comments
        if (NARRATION_COMMENT_RE.test(content)) {
          recordViolation(
            currentFile,
            lineNo,
            `[COMMENT_NOISE] ${currentFile}:${lineNo} — AI process-narration comment on added line`,
          );
        }
      }

      // Rule 2 (additions side): Track real assertion additions in hunk
      if (hunkTracker && !isMarkdownDoc(currentFile) && isAssertionLine(content)) {
        hunkTracker.addedCount += 1;
      }
      continue;
    }

    if (line.startsWith('-')) {
      const content = line.slice(1);
      // Rule 2 (deletions side): Track real assertion deletions in hunk
      if (hunkTracker && !isMarkdownDoc(currentFile) && isAssertionLine(content)) {
        hunkTracker.removedCount += 1;
        if (hunkTracker.firstRemovedLine === null) {
          hunkTracker.firstRemovedLine = currentNewLine;
        }
      }
      continue;
    }

    if (line.startsWith(' ')) {
      currentNewLine += 1;
    }
  }

  flushHunk();

  return {
    passed: violations.length === 0,
    violations,
    ...(firstFile !== undefined ? { file: firstFile, line: firstLine } : {}),
  };
}
