import type { CSSProperties } from 'react';
import { ICON_PATHS, type IconName } from './icons';

export interface IconProps {
  name: IconName;
  size?: number;
  className?: string;
  fill?: string;
}

export function Icon({ name, size = 17, className = '', fill = 'none' }: IconProps) {
  const markup = ICON_PATHS[name] ?? '';
  return (
    <svg
      className={`i ${className}`.trim()}
      style={{ '--s': `${size}px` } as CSSProperties}
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      fill={fill}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: markup }}
    />
  );
}

/** A folded paper bird that is also a check mark: sent out, and back with it done. Same drawing as public/icon.svg. */
export function Logo({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 512 512" aria-hidden="true">
      <rect x="16" y="16" width="480" height="480" rx="112" fill="#ffd34e" />
      <g strokeWidth="8" strokeLinejoin="round">
        <path d="M96 218 228 272 210 388Z" fill="#fff" stroke="#fff" />
        <path d="M228 272 420 120 210 388Z" fill="#16161a" stroke="#16161a" />
        <path d="M420 120 300 356 210 388Z" fill="#ff5a36" stroke="#ff5a36" />
      </g>
    </svg>
  );
}

/** "said" and "done" share their d. */
export function Wordmark() {
  return <span className="word" aria-label="Saidone">sai<i>d</i><b>one</b></span>;
}

export function ClaudeSpark() {
  return (
    <svg className="claude" viewBox="0 0 28 28" aria-hidden="true">
      {Array.from({ length: 13 }, (_, i) => (
        <path
          key={i}
          d={`M14 14 L${i % 3 === 0 ? 12.5 : 14.5} ${i % 2 ? 1.8 : 3}`}
          transform={`rotate(${i * 27.7} 14 14)`}
          stroke="#d97753"
          strokeWidth={i % 3 === 1 ? 2.8 : 2.3}
          strokeLinecap="round"
        />
      ))}
    </svg>
  );
}

const FILE_ICONS: Array<[RegExp, IconName]> = [
  [/\.(test|spec)\./, 'FlaskConical'],
  [/\.(md|mdx|txt|rst|pdf|docx?)$|^(license|readme|changelog)/, 'FileText'],
  [/\.(png|jpe?g|gif|webp|svg|ico|avif|heic)$/, 'FileImage'],
  [/\.(json|ya?ml|toml|lock|ini|env)$|^\.|rc$/, 'FileCog'],
  [/\.(sh|zsh|bash|ps1|command)$|^(makefile|dockerfile)$/, 'FileTerminal'],
  [/\.(tsx?|jsx?|mjs|cjs|py|go|rs|rb|java|kt|swift|c|h|cpp|cs|php|html?|s?css|vue|svelte|sql)$/, 'FileCode'],
];

/** One line drawing for each kind of file, as quiet as the folders beside it. */
export function FileTypeBadge({ filename }: { filename: string }) {
  const name = filename.toLowerCase().split('/').pop()!;
  return <span className="filetype"><Icon name={FILE_ICONS.find(([re]) => re.test(name))?.[1] ?? 'File'} size={16} /></span>;
}
