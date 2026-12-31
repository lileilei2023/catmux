import { useMemo } from 'react';
import type { DiffFile } from '@relay/shared';
import { basename, copyToClipboard, highlightCodeLine } from '../utils/format';
import { FileTypeBadge, Icon } from './Icon';

export function DiffBlock({
  file,
  expanded = false,
  onExpand,
  onCopy,
}: {
  file: DiffFile;
  expanded?: boolean;
  onExpand?: () => void;
  onCopy: (msg: string) => void;
}) {
  const lines = useMemo(() => {
    const raw = (file.patch || '').replace(/\r\n/g, '\n').split('\n');
    let oldNo = 1;
    let newNo = 1;
    return raw.map((line, idx) => {
      if (line.startsWith('@@')) {
        const m = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
        if (m) {
          oldNo = Number.parseInt(m[1], 10);
          newNo = Number.parseInt(m[2], 10);
        }
        return { kind: 'hunk' as const, key: idx, text: line, num: '', sign: '' };
      }
      if (
        line.startsWith('+++') ||
        line.startsWith('---') ||
        line.startsWith('diff --git') ||
        line.startsWith('index ')
      ) {
        return { kind: 'meta' as const, key: idx, text: line, num: '', sign: '' };
      }
      if (line.startsWith('+')) {
        const num = String(newNo++);
        return { kind: 'plus' as const, key: idx, text: line.slice(1), num, sign: '+' };
      }
      if (line.startsWith('-')) {
        const num = String(oldNo++);
        return { kind: 'minus' as const, key: idx, text: line.slice(1), num, sign: '−' };
      }
      const num = String(newNo++);
      oldNo++;
      return {
        kind: 'ctx' as const,
        key: idx,
        text: line.startsWith(' ') ? line.slice(1) : line,
        num,
        sign: ' ',
      };
    });
  }, [file.patch]);

  const handleCopyPatch = async () => {
    const ok = await copyToClipboard(file.patch || '');
    onCopy(ok ? `已复制 ${basename(file.path)} Diff` : '复制失败');
  };

  return (
    <div className="differ">
      <div className="diffbar row">
        <FileTypeBadge filename={basename(file.path)} />
        <span className="cut" title={file.path}>
          {basename(file.path)}
        </span>
        <span className="push" />
        <button
          type="button"
          className="icon"
          title="复制 Diff 补丁"
          aria-label="复制 Diff 补丁"
          onClick={() => void handleCopyPatch()}
        >
          <Icon name="Copy" size={14} />
        </button>
        {!expanded && onExpand && (
          <button
            type="button"
            className="icon"
            title="放大查看 Diff"
            aria-label="放大查看 Diff"
            onClick={onExpand}
          >
            <Icon name="Maximize2" size={14} />
          </button>
        )}
      </div>
      <div className="diffbody">
        {lines.map((row) => {
          if (row.kind === 'meta') return null;
          if (row.kind === 'hunk') {
            return (
              <div key={row.key} className="hunk">
                {row.text}
              </div>
            );
          }
          return (
            <div
              key={row.key}
              className={`dline ${
                row.kind === 'plus' ? 'plus' : row.kind === 'minus' ? 'minus' : ''
              }`}
            >
              <span className="num">{row.num}</span>
              <span className="sign">{row.sign}</span>
              <span className="txt">{highlightCodeLine(row.text)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
