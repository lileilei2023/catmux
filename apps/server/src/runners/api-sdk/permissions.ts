import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type PermissionDecision = 'allow' | 'ask' | 'deny';
export type PermissionRiskLevel = 'low' | 'medium' | 'high';

export interface ToolPermissionEvaluationInput {
  toolName: string;
  toolInput: Record<string, unknown>;
  cwd: string;
  allowedWriteRoot?: string;
  allowedBashPrefixes?: string[];
}

export interface ToolPermissionEvaluationResult {
  decision: PermissionDecision;
  reason: string;
  riskLevel: PermissionRiskLevel;
  target?: string;
}

export const DEFAULT_ALLOWED_BASH_PREFIXES: readonly string[] = [
  'pnpm',
  'npm',
  'npx',
  'node',
  'vitest',
  'pytest',
  'tsc',
  'go test',
  'go vet',
  'cargo test',
  'git status',
  'git diff',
  'git log',
  'git show',
  'ls',
  'cat',
  'rg',
];

const READ_FILE_TOOLS = new Set(['Read', 'Glob', 'Grep']);
const WRITE_FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SAFE_INTERNAL_TOOLS = new Set([
  'Agent',
  'Task',
  'TodoWrite',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskUpdate',
  'TaskStop',
  'ToolSearch',
  'LSP',
  'ListAgents',
]);

const SAFE_DEV_PATHS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr']);

const DANGEROUS_ENV_KEYS = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'NODE_OPTIONS',
  'BASH_ENV',
  'ENV',
  'IFS',
]);

function expandHomePath(rawPath: string): string {
  if (rawPath === '~') return os.homedir();
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

/**
 * Resolve a filesystem path to its canonical realpath while handling paths
 * whose leaf (or several trailing segments) do not yet exist on disk.
 * Walking up to the nearest existing ancestor defeats symlink directory escapes.
 */
export function resolveCanonicalPath(targetPath: string): string {
  const absolute = path.resolve(targetPath);
  const trailingSegments: string[] = [];
  let cursor = absolute;

  while (true) {
    try {
      const realAncestor = fs.realpathSync(cursor);
      return trailingSegments.length > 0
        ? path.join(realAncestor, ...trailingSegments.reverse())
        : realAncestor;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return absolute;
      }
      trailingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Check whether `candidatePath` is equal to or strictly inside `rootDir`.
 */
export function isWithinRoot(candidatePath: string, rootDir: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(candidatePath));
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`)) return false;
  if (path.isAbsolute(rel)) return false;
  return true;
}

export function resolveSafeTargetPath(
  rawPath: string,
  baseDir: string,
): { resolved: string; real: string; isSymlinkEscape: boolean } {
  const expanded = expandHomePath(rawPath);
  const resolved = path.resolve(baseDir, expanded);
  const real = resolveCanonicalPath(resolved);
  const canonicalBase = resolveCanonicalPath(baseDir);
  const resolvedInsideBase = isWithinRoot(resolved, path.resolve(baseDir));
  const realInsideBase = isWithinRoot(real, canonicalBase);
  return {
    resolved,
    real,
    isSymlinkEscape: resolvedInsideBase && !realInsideBase,
  };
}

function normalizePosix(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * Detect sensitive credential / key / system secret paths.
 */
export function isSensitivePath(
  rawPath: string,
  resolvedPath?: string,
  realPath?: string,
): { sensitive: boolean; pattern?: string } {
  const candidates = [rawPath, resolvedPath, realPath].filter(
    (v): v is string => typeof v === 'string' && v.length > 0,
  );

  for (const candidate of candidates) {
    const posix = normalizePosix(candidate);
    const segments = posix.split('/').filter(Boolean);
    const basename = path.posix.basename(posix);
    const lowerBase = basename.toLowerCase();

    // .env or .env.*
    if (lowerBase === '.env' || lowerBase.startsWith('.env.')) {
      return { sensitive: true, pattern: '.env' };
    }
    // .ssh directory or anything inside it
    if (segments.some((seg) => seg === '.ssh')) {
      return { sensitive: true, pattern: '.ssh' };
    }
    // ~/.aws or .aws directory
    if (segments.some((seg) => seg === '.aws')) {
      return { sensitive: true, pattern: '.aws' };
    }
    // SSH private key filenames
    if (/^id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?$/i.test(lowerBase)) {
      return { sensitive: true, pattern: basename };
    }
    // System shadow / sudoers files
    if (
      posix === '/etc/shadow' ||
      posix === '/etc/gshadow' ||
      posix === '/etc/sudoers' ||
      posix.startsWith('/etc/sudoers.d/')
    ) {
      return { sensitive: true, pattern: posix };
    }
    // *.pem / *.key certificates & private keys
    if (lowerBase.endsWith('.pem')) {
      return { sensitive: true, pattern: '*.pem' };
    }
    if (lowerBase.endsWith('.key')) {
      return { sensitive: true, pattern: '*.key' };
    }
    // Other common credential stores
    if (
      segments.some((seg) => seg === '.gnupg') ||
      posix.endsWith('/.kube/config') ||
      posix.endsWith('/.docker/config.json') ||
      lowerBase === '.netrc' ||
      lowerBase === '.npmrc' ||
      lowerBase === '.pypirc'
    ) {
      return { sensitive: true, pattern: basename };
    }
  }

  return { sensitive: false };
}

function isWorkflowPath(rawPath: string, resolvedPath: string, realPath: string): boolean {
  const candidates = [rawPath, resolvedPath, realPath].map(normalizePosix);
  return candidates.some((p) => /(?:^|\/)\.github\/workflows(?:\/|$)/i.test(p));
}

function extractFileTargets(toolName: string, toolInput: Record<string, unknown>): string[] {
  const targets: string[] = [];
  const pushIfString = (val: unknown) => {
    if (typeof val === 'string' && val.trim().length > 0) {
      targets.push(val.trim());
    }
  };

  if (toolName === 'NotebookEdit') {
    pushIfString(toolInput.notebook_path);
    pushIfString(toolInput.file_path);
    pushIfString(toolInput.path);
  } else if (toolName === 'MultiEdit') {
    pushIfString(toolInput.file_path);
    pushIfString(toolInput.path);
    if (Array.isArray(toolInput.edits)) {
      for (const edit of toolInput.edits) {
        if (edit && typeof edit === 'object' && !Array.isArray(edit)) {
          pushIfString((edit as Record<string, unknown>).file_path);
        }
      }
    }
  } else {
    pushIfString(toolInput.file_path);
    pushIfString(toolInput.path);
  }

  return targets;
}

function evaluateFileToolPermission(
  input: ToolPermissionEvaluationInput,
): ToolPermissionEvaluationResult {
  const { toolName, toolInput, cwd, allowedWriteRoot } = input;
  const isWrite = WRITE_FILE_TOOLS.has(toolName);
  const effectiveRoot = path.resolve(allowedWriteRoot ?? cwd);
  const canonicalRoot = resolveCanonicalPath(effectiveRoot);

  const targets = extractFileTargets(toolName, toolInput);

  // Glob / Grep without an explicit path search within cwd; still inspect pattern for sensitive targets.
  if (targets.length === 0) {
    if (!isWrite) {
      const pattern = typeof toolInput.pattern === 'string' ? toolInput.pattern : '';
      if (pattern) {
        const patternSensitivity = checkSensitivePattern(pattern);
        if (patternSensitivity.sensitive) {
          return {
            decision: 'ask',
            riskLevel: 'high',
            reason: `搜索模式涉及敏感凭据路径 (${patternSensitivity.pattern})，需人工审批`,
            target: pattern,
          };
        }
      }
      return {
        decision: 'allow',
        riskLevel: 'low',
        reason: `允许在工作区内执行只读检索 (${toolName})`,
        target: cwd,
      };
    }

    return {
      decision: 'ask',
      riskLevel: 'medium',
      reason: `${toolName} 未提供明确的目标路径，需人工审批`,
    };
  }

  for (const rawTarget of targets) {
    const { resolved, real } = resolveSafeTargetPath(rawTarget, cwd);
    const sensitivity = isSensitivePath(rawTarget, resolved, real);
    if (sensitivity.sensitive) {
      return {
        decision: 'ask',
        riskLevel: 'high',
        reason: `命中敏感凭据路径 (${sensitivity.pattern})：${rawTarget}`,
        target: rawTarget,
      };
    }

    const resolvedInside = isWithinRoot(resolved, effectiveRoot);
    const realInside = isWithinRoot(real, canonicalRoot);

    if (!resolvedInside || !realInside) {
      const escapeHint =
        resolvedInside && !realInside
          ? `检测到符号链接逃逸 (${rawTarget} -> ${real})`
          : `目标路径超出允许的工作区根目录 (${effectiveRoot})`;
      return {
        decision: 'ask',
        riskLevel: 'high',
        reason: `${isWrite ? '越界写入拦截' : '越界读取拦截'}：${escapeHint}`,
        target: rawTarget,
      };
    }

    if (isWrite && isWorkflowPath(rawTarget, resolved, real)) {
      return {
        decision: 'ask',
        riskLevel: 'high',
        reason: `禁止无人值守自动修改 .github/workflows 文件：${rawTarget}`,
        target: rawTarget,
      };
    }
  }

  // Also check Glob/Grep pattern for sensitive path names
  if (!isWrite && typeof toolInput.pattern === 'string' && toolInput.pattern.length > 0) {
    const patternSensitivity = checkSensitivePattern(toolInput.pattern);
    if (patternSensitivity.sensitive) {
      return {
        decision: 'ask',
        riskLevel: 'high',
        reason: `搜索模式涉及敏感凭据 (${patternSensitivity.pattern})，需人工审批`,
        target: toolInput.pattern,
      };
    }
  }

  return {
    decision: 'allow',
    riskLevel: 'low',
    reason: isWrite
      ? `允许在工作区根目录内写入非敏感文件 (${targets[0]})`
      : `允许在工作区根目录内读取非敏感文件 (${targets[0]})`,
    target: targets[0],
  };
}

function checkSensitivePattern(pattern: string): { sensitive: boolean; pattern?: string } {
  const lower = pattern.toLowerCase();
  if (/(?:^|\/|\*)\.env(?:\b|\.|\/|$)/.test(lower)) {
    return { sensitive: true, pattern: '.env' };
  }
  if (/(?:^|\/)\.ssh(?:\/|$)/.test(lower)) {
    return { sensitive: true, pattern: '.ssh' };
  }
  if (/(?:^|\/)\.aws(?:\/|$)/.test(lower)) {
    return { sensitive: true, pattern: '.aws' };
  }
  if (/\bid_(?:rsa|ed25519|ecdsa|dsa)\b/.test(lower)) {
    return { sensitive: true, pattern: 'ssh_private_key' };
  }
  if (/\/etc\/shadow\b/.test(lower)) {
    return { sensitive: true, pattern: '/etc/shadow' };
  }
  if (/\.pem\b/.test(lower)) {
    return { sensitive: true, pattern: '*.pem' };
  }
  if (/\.key\b/.test(lower)) {
    return { sensitive: true, pattern: '*.key' };
  }
  return { sensitive: false };
}

interface DangerousPatternRule {
  label: string;
  regex: RegExp;
}

const DANGEROUS_BASH_RULES: readonly DangerousPatternRule[] = [
  {
    label: 'rm -rf 强制递归删除',
    regex:
      /\brm\s+(?:[^;&|\n]*\s)?(?:-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|--recursive\b[^;&|\n]*--force\b|--force\b[^;&|\n]*--recursive\b|-r\s+-f\b|-f\s+-r\b)/i,
  },
  {
    label: 'git push 强制推送 (--force / -f)',
    regex:
      /\bgit\b[^;&|\n]*\bpush\b[^;&|\n]*(?:--force(?:-with-lease)?\b|(?:^|\s)-[a-zA-Z]*f\b)/,
  },
  {
    label: '修改或操作 .github/workflows 工作流',
    regex: /\.github\/workflows\b/i,
  },
  {
    label: 'sudo 提权执行',
    regex: /(?:^|[\s;|&(])sudo\b/,
  },
  {
    label: 'chmod 777 高危权限修改',
    regex: /\bchmod\b[^;&|\n]*(?:\b0?777\b|a\+rwx\b)/,
  },
  {
    label: 'mkfs 磁盘格式化命令',
    regex: /(?:^|[\s;|&(])mkfs(?:\.[a-z0-9_+-]+)?\b/i,
  },
  {
    label: 'dd if= 低级磁盘写入命令',
    regex: /(?:^|[\s;|&(])dd\b[^;&|\n]*\bif=/,
  },
  {
    label: '远程脚本管道执行 (curl/wget | sh)',
    regex: /\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|fish|python3?|node)\b/i,
  },
  {
    label: '本地文件网络上传 (curl -F / --data-binary @)',
    regex:
      /\bcurl\b[^;&|\n]*(?:\s-(?:[a-zA-Z]*F|[a-zA-Z]*T)\b|\s--form(?:-string)?\b|\s--upload-file\b|\s(?:--data(?:-binary|-raw|-urlencode)?|-d)\s*=?\s*@)/,
  },
  {
    label: '本地文件网络上传 (wget --post-file)',
    regex: /\bwget\b[^;&|\n]*--post-file\b/,
  },
];

const SENSITIVE_BASH_PATH_RULES: readonly DangerousPatternRule[] = [
  { label: '.env 凭据文件', regex: /(?:^|[\s"'=<>:/])\.env(?:\.[a-zA-Z0-9_-]+)?(?=$|[\s"'`;|&<>])/i },
  { label: '.ssh 凭据目录', regex: /(?:^|[\s"'=<>:/~])\.ssh(?:\/|$|[\s"'`;|&<>])/ },
  { label: '.aws 凭据目录', regex: /(?:^|[\s"'=<>:/~])\.aws(?:\/|$|[\s"'`;|&<>])/ },
  { label: 'SSH 私钥 (id_rsa / id_ed25519)', regex: /\bid_(?:rsa|ed25519|ecdsa|dsa)\b/i },
  { label: '/etc/shadow 系统密码文件', regex: /\/etc\/(?:g?shadow|sudoers)\b/ },
  { label: '私钥/证书文件 (*.pem / *.key)', regex: /(?:^|[\s"'=<>:/])[^\s"'`;|&<>]+\.(?:pem|key)(?=$|[\s"'`;|&<>])/i },
];

/**
 * Split a shell command into segments separated by `;`, `&&`, `||`, `|`, or `\n`
 * while respecting single and double quotes.
 */
function splitShellSegments(command: string): { segments: string[]; hasChaining: boolean } {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let hasChaining = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }

    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }

    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }

    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      hasChaining = true;
      if (current.trim().length > 0) segments.push(current.trim());
      current = '';
      i += 1;
      continue;
    }

    if (ch === ';' || ch === '|' || ch === '\n') {
      hasChaining = true;
      if (current.trim().length > 0) segments.push(current.trim());
      current = '';
      continue;
    }

    current += ch;
  }

  if (current.trim().length > 0) {
    segments.push(current.trim());
  }

  return { segments, hasChaining };
}

/**
 * Check for command substitution (`$(...)` or backticks) outside single quotes.
 */
function hasCommandSubstitution(command: string): boolean {
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === '`' || (ch === '$' && next === '(')) return true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '`' || (ch === '$' && next === '(')) {
      return true;
    }
  }
  return false;
}

/**
 * Detect absolute paths or `~/` paths in a shell command that fall outside `effectiveRoot`.
 */
function findOutsideWorkspacePaths(
  command: string,
  cwd: string,
  effectiveRoot: string,
  canonicalRoot: string,
): string | null {
  // Match absolute or home-relative path tokens (not preceded by URL scheme like https:// or flag letters)
  const tokenRegex = /(?:^|[\s"'=<>])((?:~\/|~(?=$|[\s"'`;|&<>])|\/)[^\s"'`;|&<>]+)/g;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(command)) !== null) {
    const rawToken = match[1]!;
    // Ignore URL schemes like http://... or https://...
    const prefixStart = Math.max(0, match.index - 8);
    const preceding = command.slice(prefixStart, match.index + 1);
    if (/https?:\/?$/i.test(preceding) || /:\/$/.test(preceding)) {
      continue;
    }
    // Strip trailing punctuation like ) or , if not part of filename
    const cleaned = rawToken.replace(/[),]+$/, '');
    if (!cleaned || SAFE_DEV_PATHS.has(cleaned)) continue;

    const { resolved, real } = resolveSafeTargetPath(cleaned, cwd);
    if (!isWithinRoot(resolved, effectiveRoot) || !isWithinRoot(real, canonicalRoot)) {
      return cleaned;
    }
  }

  // Also check explicit parent directory traversal (`..`) escaping effectiveRoot
  const relTraversalRegex = /(?:^|[\s"'=<>])((?:\.\.\/)+[^\s"'`;|&<>]*|\.\.(?=$|[\s"'`;|&<>]))/g;
  while ((match = relTraversalRegex.exec(command)) !== null) {
    const rawToken = match[1]!;
    const { resolved, real } = resolveSafeTargetPath(rawToken, cwd);
    if (!isWithinRoot(resolved, effectiveRoot) || !isWithinRoot(real, canonicalRoot)) {
      return rawToken;
    }
  }

  return null;
}

/**
 * Strip benign leading `KEY=VALUE` environment variable assignments from a shell segment.
 * Returns null if a dangerous env var (e.g. LD_PRELOAD) is assigned.
 */
function stripBenignEnvPrefix(segment: string): string | null {
  let rest = segment.trim();
  const envAssignRegex = /^([A-Za-z_][A-Za-z0-9_]*)=([^\s;|&]*)\s+/;
  while (true) {
    const m = envAssignRegex.exec(rest);
    if (!m) break;
    const key = m[1]!;
    if (DANGEROUS_ENV_KEYS.has(key)) {
      return null;
    }
    rest = rest.slice(m[0].length).trimStart();
  }
  return rest;
}

function matchesAllowedPrefix(segment: string, prefixes: readonly string[]): boolean {
  const cleaned = stripBenignEnvPrefix(segment);
  if (!cleaned) return false;

  for (const rawPrefix of prefixes) {
    const prefix = rawPrefix.trim();
    if (!prefix) continue;
    if (cleaned === prefix) return true;
    if (cleaned.startsWith(prefix)) {
      const boundaryChar = cleaned[prefix.length];
      if (boundaryChar === ' ' || boundaryChar === '\t') {
        return true;
      }
    }
  }
  return false;
}

function evaluateBashPermission(
  input: ToolPermissionEvaluationInput,
): ToolPermissionEvaluationResult {
  const { toolInput, cwd, allowedWriteRoot, allowedBashPrefixes } = input;
  const command = typeof toolInput.command === 'string' ? toolInput.command.trim() : '';

  if (!command) {
    return {
      decision: 'ask',
      riskLevel: 'medium',
      reason: 'Bash 命令为空，需人工确认',
    };
  }

  const effectiveRoot = path.resolve(allowedWriteRoot ?? cwd);
  const canonicalRoot = resolveCanonicalPath(effectiveRoot);

  // 1. High-risk command pattern checks
  for (const rule of DANGEROUS_BASH_RULES) {
    if (rule.regex.test(command)) {
      return {
        decision: 'ask',
        riskLevel: 'high',
        reason: `命中高危命令规则 (${rule.label})，需人工审批`,
        target: command,
      };
    }
  }

  // 2. Sensitive credential paths in Bash command
  for (const rule of SENSITIVE_BASH_PATH_RULES) {
    if (rule.regex.test(command)) {
      return {
        decision: 'ask',
        riskLevel: 'high',
        reason: `Bash 命令涉及敏感凭据路径 (${rule.label})，需人工审批`,
        target: command,
      };
    }
  }

  // 3. Command substitution (`$(...)` or backticks) can hide arbitrary commands
  if (hasCommandSubstitution(command)) {
    return {
      decision: 'ask',
      riskLevel: 'high',
      reason: 'Bash 命令包含命令替换 ($(...) / 反引号)，需人工审批',
      target: command,
    };
  }

  // 4. Out-of-workspace absolute path or parent traversal access (especially under ;/&&/|)
  const { segments, hasChaining } = splitShellSegments(command);
  const outsidePath = findOutsideWorkspacePaths(command, cwd, effectiveRoot, canonicalRoot);
  if (outsidePath) {
    return {
      decision: 'ask',
      riskLevel: 'high',
      reason: hasChaining
        ? `命令链接访问工作区外路径 (${outsidePath})，需人工审批`
        : `Bash 命令访问工作区外路径 (${outsidePath})，需人工审批`,
      target: command,
    };
  }

  // 5. Reject unquoted output redirection (>, >>) except safe fd/devnull redirects
  const strippedSafeRedirects = command
    .replace(/\b[0-9]*>&[0-9]+\b/g, '')
    .replace(/\b[0-9]*>\s*\/dev\/null\b/g, '');
  if (/(?:^|[^-])>{1,2}/.test(strippedSafeRedirects)) {
    return {
      decision: 'ask',
      riskLevel: 'medium',
      reason: 'Bash 命令包含文件重定向写入 (> / >>)，需人工审批',
      target: command,
    };
  }

  // 6. Whitelist prefix verification across every segment
  const prefixes =
    allowedBashPrefixes && allowedBashPrefixes.length > 0
      ? allowedBashPrefixes
      : DEFAULT_ALLOWED_BASH_PREFIXES;

  if (segments.length === 0) {
    return {
      decision: 'ask',
      riskLevel: 'medium',
      reason: '无法解析 Bash 命令分段，需人工审批',
      target: command,
    };
  }

  for (const segment of segments) {
    if (!matchesAllowedPrefix(segment, prefixes)) {
      return {
        decision: 'ask',
        riskLevel: 'medium',
        reason: `Bash 命令未命中项目白名单前缀：${segment}`,
        target: command,
      };
    }
  }

  return {
    decision: 'allow',
    riskLevel: 'low',
    reason: 'Bash 命令命中安全白名单且无高危模式',
    target: command,
  };
}

/**
 * Deterministic 0-Token permission guardrail evaluator for Engine B (`ApiSdkRunner`).
 */
export function evaluateToolPermission(
  input: ToolPermissionEvaluationInput,
): ToolPermissionEvaluationResult {
  const { toolName } = input;

  if (READ_FILE_TOOLS.has(toolName) || WRITE_FILE_TOOLS.has(toolName)) {
    return evaluateFileToolPermission(input);
  }

  if (toolName === 'Bash' || toolName === 'PowerShell') {
    return evaluateBashPermission(input);
  }

  if (SAFE_INTERNAL_TOOLS.has(toolName)) {
    return {
      decision: 'allow',
      riskLevel: 'low',
      reason: `允许内部协作工具 (${toolName})`,
    };
  }

  return {
    decision: 'ask',
    riskLevel: 'medium',
    reason: `工具 ${toolName} 不在自动放行白名单中，需人工审批`,
  };
}
