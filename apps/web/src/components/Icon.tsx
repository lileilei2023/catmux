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

export function RelayLogo({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <rect x="1" y="1" width="30" height="30" rx="9" fill="#d97757" />
      <path d="M7 22 15 8h5L12 22Z" fill="white" />
      <path d="m15 23 6.7-11.7 2.6 4.6-4 7.1Z" fill="#ffdac2" />
    </svg>
  );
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

export function FileTypeBadge({ filename }: { filename: string }) {
  const lower = filename.toLowerCase();
  if (lower.includes('.test.') || lower.includes('.spec.')) {
    return (
      <span className="filetype test">
        <Icon name="FlaskConical" size={16} />
      </span>
    );
  }
  if (lower.endsWith('.tsx') || lower.endsWith('.jsx')) {
    return (
      <span className="filetype react">
        <Icon name="Atom" size={17} />
      </span>
    );
  }
  if (lower.endsWith('.css') || lower.endsWith('.scss')) {
    return <span className="filetype css">CS</span>;
  }
  if (lower.endsWith('.json')) {
    return <span className="filetype json">{'{}'}</span>;
  }
  const ext = lower.split('.').pop()?.slice(0, 2).toUpperCase() || 'FI';
  return <span className="filetype">{ext}</span>;
}
