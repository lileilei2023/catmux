import { createElement, type ReactNode } from 'react';

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 100_000) return `${Math.round(n / 1_000)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

/** "8.8 万", "21 万"; the unit people here count large numbers in. */
export function formatWan(n: number): string {
  if (n < 10_000) return formatTokens(n);
  return `${n < 100_000 ? (n / 10_000).toFixed(1).replace(/\.0$/, '') : Math.round(n / 10_000)} 万`;
}

export function formatCountdown(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatClockTime(ts: number | null | undefined): string {
  if (!ts) return '';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** "刚刚", "5分钟", "3小时", "2天" */
export function formatAgo(ts: number, now = Date.now()): string {
  const min = Math.floor(Math.max(0, now - ts) / 60_000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min}分钟`;
  if (min < 1440) return `${Math.floor(min / 60)}小时`;
  return `${Math.floor(min / 1440)}天`;
}

/** The time today, with the date on other days. */
export function formatWhen(ts: number, now = Date.now()): string {
  const d = new Date(ts);
  return d.toDateString() === new Date(now).toDateString() ? formatClockTime(ts) : `${d.getMonth() + 1}月${d.getDate()}日 ${formatClockTime(ts)}`;
}

/** "今天", "昨天", "12月28日", with the year when it is another one. */
export function formatDay(ts: number, now = Date.now()): string {
  const d = new Date(ts);
  const today = new Date(now);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return '今天';
  if (d.toDateString() === yesterday.toDateString()) return '昨天';
  return `${d.getFullYear() === today.getFullYear() ? '' : `${d.getFullYear()}年`}${d.getMonth() + 1}月${d.getDate()}日`;
}

export function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec} 秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分${sec % 60 ? ` ${sec % 60} 秒` : ''}`;
  return `${Math.floor(sec / 3600)} 小时 ${Math.floor((sec % 3600) / 60)} 分`;
}

export function formatShortId(id: string): string {
  if (!id) return '';
  if (id.length <= 10) return id;
  return id.slice(0, 8);
}

export function basename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function dirname(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx > 0 ? normalized.slice(0, idx) : '';
}

/**
 * Copy text to clipboard with fallback for HTTP non-secure contexts.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    textarea.style.top = '0';
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/**
 * Lightweight, 100% XSS-safe syntax highlighter returning React nodes.
 * Mirrors prototype highlight tokens (.kw, .str, .fn, .typ, .cm).
 */
const CODE_TOKEN_RE =
  /(\/\/.*|'[^'\\]*(?:\\.[^'\\]*)*'|"[^"\\]*(?:\\.[^"\\]*)*"|`[^`\\]*(?:\\.[^`\\]*)*`|\b(?:import|from|export|function|const|let|var|return|case|switch|default|type|interface|if|else|for|while|await|async|try|catch|throw|new|class|extends|implements|true|false|null|undefined)\b|\b(?:string|number|boolean|void|unknown|any|Promise|Record|Order|Badge|Session|Project)\b|\w+(?=\())/g;

const KW_SET = new Set([
  'import', 'from', 'export', 'function', 'const', 'let', 'var', 'return',
  'case', 'switch', 'default', 'type', 'interface', 'if', 'else', 'for',
  'while', 'await', 'async', 'try', 'catch', 'throw', 'new', 'class',
  'extends', 'implements', 'true', 'false', 'null', 'undefined',
]);

const TYP_SET = new Set([
  'string', 'number', 'boolean', 'void', 'unknown', 'any', 'Promise',
  'Record', 'Order', 'Badge', 'Session', 'Project',
]);

export function highlightCodeLine(line: string): ReactNode {
  if (!line) return ' ';
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  CODE_TOKEN_RE.lastIndex = 0;

  while ((match = CODE_TOKEN_RE.exec(line)) !== null) {
    if (match.index > lastIndex) {
      parts.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    let cls = 'fn';
    if (token.startsWith('//')) cls = 'cm';
    else if (token.startsWith("'") || token.startsWith('"') || token.startsWith('`')) cls = 'str';
    else if (TYP_SET.has(token)) cls = 'typ';
    else if (KW_SET.has(token)) cls = 'kw';
    parts.push(
      createElement('span', { key: `${match.index}-${token}`, className: cls }, token),
    );
    lastIndex = match.index + token.length;
  }
  if (lastIndex < line.length) {
    parts.push(line.slice(lastIndex));
  }
  return parts.length > 0 ? parts : ' ';
}
