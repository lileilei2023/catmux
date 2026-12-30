import { useEffect, useId, useRef, useState } from 'react';
import type { CreateRemoteHostRequest } from '@relay/shared';
import { apiClient, type DirectoryPreview } from '../api/client';

type Connection = Pick<CreateRemoteHostRequest, 'host' | 'username' | 'port' | 'identity_file' | 'proxy_jump'>;

export function RemotePathField({ connection, label, value, onChange, placeholder }: {
  connection?: Connection | null;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<DirectoryPreview | null>(null);
  const [message, setMessage] = useState('');
  const [active, setActive] = useState(-1);
  const { host, username, port, identity_file, proxy_jump } = connection ?? {};

  useEffect(() => {
    setActive(-1);
    setResult(null);
    setMessage('');
    if (!open || !host || !username || !port) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setMessage('正在读取远端目录…');
      try {
        const data = await apiClient.previewDirectories({
          host, username, port, identity_file, proxy_jump, path: value || '~',
        }, controller.signal);
        if (controller.signal.aborted) return;
        setResult(data);
        setMessage(data.truncated ? '仅显示前 200 项，请输入更多字符' :
          data.directories.length ? '' : '没有匹配的子目录');
      } catch (error) {
        if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : '读取目录失败');
      }
    }, 280);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [open, value, host, username, port, identity_file, proxy_jump]);

  const items = result?.directories ?? [];
  function select(name: string) {
    if (!result) return;
    onChange(result.base.replace(/\/$/, '') + '/' + name);
    input.current?.focus();
  }

  return (
    <>
      <label className="field">
        {label}
        <input ref={input} type="text" className="mono" value={value} placeholder={placeholder}
          autoComplete="off" onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
          onChange={e => { onChange(e.target.value); setOpen(true); }}
          role={connection ? 'combobox' : undefined} aria-controls={connection ? id : undefined}
          aria-expanded={connection ? open && !!items.length : undefined}
          aria-activedescendant={active >= 0 ? id + '-' + active : undefined}
          onKeyDown={e => {
            if (!connection || e.nativeEvent.isComposing) return;
            if (e.key === 'Escape' && open) {
              e.stopPropagation();
              setOpen(false);
            } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setOpen(true);
              if (!items.length) return;
              const next = e.key === 'ArrowDown' ? (active + 1) % items.length :
                active <= 0 ? items.length - 1 : active - 1;
              setActive(next);
              document.getElementById(id + '-' + next)?.scrollIntoView({ block: 'nearest' });
            } else if (e.key === 'Enter' && active >= 0 && items[active]) {
              e.preventDefault();
              select(items[active]);
            }
          }}
        />
      </label>
      {connection && open && (
        <>
          {message && <small role="status">{message}</small>}
          {!!items.length && (
            <div className="remote-path-list mono" role="listbox" id={id} aria-label="远端子目录">
              {items.map((name, i) => (
                <div key={name} role="option" aria-selected={active === i} id={id + '-' + i}
                  onMouseDown={e => e.preventDefault()} onClick={() => select(name)}>
                  {name}/
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </>
  );
}
