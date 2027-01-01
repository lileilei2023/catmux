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

/** What was said, and that it is done. */
export function Logo({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <rect x="1" y="1" width="30" height="30" rx="8.5" fill="#d97757" />
      <path d="M10.5 7.5h11A4.5 4.5 0 0 1 26 12v5.5a4.5 4.5 0 0 1-4.5 4.5h-6.2l-4.6 3.9c-.6.5-1.4.1-1.4-.6V22A4.5 4.5 0 0 1 6 17.5V12a4.5 4.5 0 0 1 4.5-4.5Z" fill="white" />
      <path d="m11.6 14.9 3.1 3.1 5.9-6.2" fill="none" stroke="#d97757" strokeWidth="2.7" strokeLinecap="round" strokeLinejoin="round" />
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
