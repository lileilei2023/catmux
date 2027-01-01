import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ORIGIN_HOST_ID } from '@relay/shared';
import type { AgentCli, AgentModels, CreateRemoteHostRequest, RemoteHost, ToolStatus } from '@relay/shared';
import { getTools } from '../api/flowApi';
import { errorText } from '../api/request';
import { useHereName, usePlace } from '../store/place';
import { useRelay } from '../store/RelayContext';
import { useDeviceModels } from '../store/useDeviceModels';
import { copyToClipboard, formatWhen } from '../utils/format';
import { Icon } from './Icon';
import { AGENT_META, AGENT_ORDER, AgentIcon, getModelDisplayLabel, modelsOn, optionLabel } from './ModelEffortPicker';
import { PlacePanel } from './PlacePanel';
import { RemotePathField } from './RemotePathField';

/** What goes missing without each tool. */
const WITHOUT: Record<ToolStatus['name'], string> = {
  claude: '开不了 Claude 对话',
  git: '管不了代码',
  tmux: '断线会中止正在跑的对话',
  gh: 'PR 只记在本地，不能同步到 GitHub',
  codex: '不能让 Codex 做事',
  node: '跑不了 Node 项目的检查',
};
const NEEDED = new Set<ToolStatus['name']>(['claude', 'git', 'tmux']);

function ToolRow({ tool }: { tool: ToolStatus }) {
  const signedOut = tool.found && tool.signed_in === false;
  const bad = !tool.found || signedOut;
  const tone = !bad ? 'green' : NEEDED.has(tool.name) ? 'red' : 'orange';
  return <li className="tool-row">
    <Icon name={bad ? 'CircleX' : 'CircleCheck'} size={15} className={tone} />
    <b>{tool.name}</b>
    <span className="cut mono small" title={tool.version ?? undefined}>{tool.version ?? ''}</span>
    <span className={`tool-state ${bad ? tone : ''}`}>
      {!tool.found ? `没装，${WITHOUT[tool.name]}` : signedOut ? `没登录，${WITHOUT[tool.name]}` : tool.signed_in ? '已登录' : ''}
    </span>
    {tool.note && <span className="tool-note">{tool.note}</span>}
  </li>;
}

/** What Codex can run there, as the device says itself. */
function CodexModels({ list }: { list: AgentModels }) {
  if (!list.detected) return list.note ? <p className="small">{list.note.replace('，这是内置列表', '，选模型时显示内置列表')}。</p> : null;
  return <p className="small machine-models"><b>Codex 模型</b>{list.models.map(m => <span key={m.id} className="tag" title={m.id}>
    {optionLabel(m)}{m.id === list.current ? ' · 当前' : ''}</span>)}
    {list.current && !list.models.some(m => m.id === list.current) && <span className="tag">{getModelDisplayLabel('codex', list.current)} · 当前</span>}</p>;
}

function Machine({ host, onEdit, onPlace }: { host: RemoteHost | null; onEdit?: () => void; onPlace?: () => void }) {
  const hereName = useHereName();
  const { removeRemoteHost, openPromptDialog, showToast, health, projects } = useRelay();
  const [tools, setTools] = useState<ToolStatus[] | null>(null);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const hostId = host?.id ?? null;
  const { device, reload } = useDeviceModels(hostId);

  const check = useCallback(async (refresh: boolean) => {
    setBusy(true);
    try {
      const res = await getTools(hostId, refresh);
      setTools(res.tools);
      setCheckedAt(res.checked_at);
      setError(null);
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  }, [hostId]);
  // Another address or command means another answer.
  const setup = host && [host.host, host.port, host.username, host.claude_bin, host.codex_bin].join();
  const checked = useRef(false);
  useEffect(() => {
    void check(checked.current);
    checked.current = true;
  }, [check, setup]);

  const lacking = (tools ?? []).filter(t => !t.found || t.signed_in === false);
  const serious = lacking.some(t => NEEDED.has(t.name));
  const unattended = host ? undefined : health?.runners.find(r => r.mode === 'api_sdk');
  const used = projects.filter(p => (p.remote_host_id ?? null) === hostId).map(p => p.name);
  const ssh = host && `ssh ${host.port === 22 ? '' : `-p ${host.port} `}${host.username}@${host.host}`;

  return <article className="box machine" aria-label={host?.name ?? hereName}>
    <header className="row">
      <Icon name={host ? 'Server' : 'Laptop'} size={18} className="blue" />
      <div className="grow">
        <h3 className="cut">{host?.name ?? hereName}</h3>
        <small className="cut">{[ssh?.slice(4), used.length ? `${used.join('、')} 在用` : '没有项目在用'].filter(Boolean).join(' · ')}</small>
      </div>
      <span className={`tag ${error ? 'red' : !tools ? '' : serious ? 'red' : lacking.length ? 'orange' : 'green'}`}>
        {error ? '连不上' : !tools ? '检查中' : lacking.length ? `缺 ${lacking.map(t => t.name).join('、')}` : '都齐了'}</span>
    </header>
    {error && <div className="notice err">{error}</div>}
    {tools && !error && <ul className="tool-list">{tools.map(tool => <ToolRow key={tool.name} tool={tool} />)}</ul>}
    {tools?.some(t => t.name === 'codex' && t.found) && !error && <CodexModels list={modelsOn(device, 'codex')} />}
    {unattended && <p className="small">{unattended.available ? '已配置 API Key，自动化可以无人值守运行。' : '没有配置 API Key，自动化不会自己运行；手动开的对话不受影响。'}</p>}
    <footer className="row wrap">
      <button type="button" className="btn tiny" disabled={busy} onClick={() => { void check(true); void reload(true); }}>
        <Icon name={busy ? 'LoaderCircle' : 'RotateCcw'} size={13} className={busy ? 'spin' : ''} />{busy ? '检查中…' : '重新检查'}</button>
      {host && ssh && <>
        <button type="button" className="btn tiny" onClick={async () => showToast(await copyToClipboard(ssh) ? `已复制：${ssh}` : '复制失败')}>复制 SSH 命令</button>
        {onPlace && <button type="button" className="btn tiny" title="合上这台电脑，流水线也继续走" onClick={onPlace}>让 Saidone 常驻在这里</button>}
        <button type="button" className="btn tiny" onClick={onEdit}>编辑</button>
        <button type="button" className="btn tiny danger" onClick={() => openPromptDialog({
          mode: 'confirm', danger: true, title: `删除设备「${host.name}」？`, confirmLabel: '删除',
          description: used.length ? `${used.join('、')} 会改成在${hereName}运行。` : undefined,
          onConfirm: async () => { try { await removeRemoteHost(host.id); } catch (err) { showToast(errorText(err)); } },
        })}>删除</button>
      </>}
      {checkedAt && !error && <small className="push">{formatWhen(checkedAt)} 检查</small>}
    </footer>
  </article>;
}

/** Each machine that can run agents, and what it lacks. */
export function RunnersPanel() {
  const { remoteHosts, addRemoteHost, editRemoteHost, showToast } = useRelay();
  const [editing, setEditing] = useState<RemoteHost | 'new' | null>(null);
  const place = usePlace();
  const [asked, setAsked] = useState<RemoteHost | null>(null);
  return <div className="stack">
    <PlacePanel asked={asked} onAsked={setAsked} />
    <div className="row"><p className="small grow">Claude 和 Codex 在这些机器上运行。</p>
      <button type="button" className="btn" onClick={() => setEditing('new')}><Icon name="Plus" size={14} />添加设备</button></div>
    <Machine host={null} />
    {remoteHosts.map(host => (host.id === ORIGIN_HOST_ID
      ? <article key={host.id} className="box machine" aria-label={host.name}><header className="row"><Icon name="Laptop" size={18} className="blue" /><div className="grow"><h3 className="cut">{host.name}</h3>
        <small>你面前的这台电脑。常驻模式下，它上面的项目用不了，切回轻量模式就恢复。</small></div></header></article>
      : <Machine key={host.id} host={host} onEdit={() => setEditing(host)} onPlace={place?.mode === 'light' && place.can_move ? () => setAsked(host) : undefined} />))}
    {editing && <RemoteHostModal mode={editing === 'new' ? 'create' : 'edit'} initialHost={editing === 'new' ? null : editing}
      onClose={() => setEditing(null)} showToast={showToast}
      onSubmit={async req => {
        if (editing === 'new') await addRemoteHost(req); else await editRemoteHost(editing.id, req);
        setEditing(null);
      }} />}
  </div>;
}

function RemoteHostModal({
  mode,
  initialHost,
  onClose,
  onSubmit,
  showToast,
}: {
  mode: 'create' | 'edit';
  initialHost: RemoteHost | null;
  onClose: () => void;
  onSubmit: (req: CreateRemoteHostRequest) => Promise<void>;
  showToast: (msg: string) => void;
}) {
  const [name, setName] = useState(initialHost?.name ?? '');
  const [host, setHost] = useState(initialHost?.host ?? '');
  const [port, setPort] = useState(String(initialHost?.port ?? 22));
  const [username, setUsername] = useState(initialHost?.username ?? '');
  const [identityFile, setIdentityFile] = useState(initialHost?.identity_file ?? '');
  const [proxyJump, setProxyJump] = useState(initialHost?.proxy_jump ?? '');
  const [defaultCwd, setDefaultCwd] = useState(initialHost?.default_cwd ?? '');
  const [defaultAgent, setDefaultAgent] = useState<AgentCli>(
    initialHost?.default_agent ?? 'claude',
  );
  const [claudeBin, setClaudeBin] = useState(initialHost?.claude_bin ?? 'claude');
  const [codexBin, setCodexBin] = useState(initialHost?.codex_bin ?? 'codex');
  const [agyBin, setAgyBin] = useState(initialHost?.agy_bin ?? 'agy');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !host.trim() || !username.trim()) {
      showToast('请填写设备名称、SSH 主机地址和用户名');
      return;
    }
    const parsedPort = Number.parseInt(port, 10);
    if (!Number.isFinite(parsedPort) || parsedPort <= 0 || parsedPort > 65535) {
      showToast('SSH 端口需为 1~65535 之间的整数');
      return;
    }
    setSaving(true);
    try {
      await onSubmit({
        name: name.trim(),
        host: host.trim(),
        port: parsedPort,
        username: username.trim(),
        identity_file: identityFile.trim() || null,
        proxy_jump: proxyJump.trim() || null,
        default_cwd: defaultCwd.trim() || null,
        claude_bin: claudeBin.trim() || 'claude',
        codex_bin: codexBin.trim() || 'codex',
        agy_bin: agyBin.trim() || 'agy',
        default_agent: defaultAgent,
      });
    } catch (err) {
      showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={mode === 'edit' ? '编辑设备' : '添加设备'}
      >
        <div className="row spread modalhead">
          <h2>{mode === 'edit' ? `编辑设备 · ${initialHost?.name}` : '添加设备'}</h2>
          <button type="button" className="icon" aria-label="关闭" onClick={onClose}>
            <Icon name="X" size={17} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="grid">
            <label className="field" style={{ marginTop: 0 }}>
              设备名称
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：dev-gpu-b"
                autoFocus
              />
            </label>

            <label className="field" style={{ marginTop: 0 }}>
              用户名
              <input
                type="text"
                className="mono"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="例如：ubuntu"
              />
            </label>
          </div>

          <div className="grid">
            <label className="field">
              SSH 主机地址（IP / 域名）
              <input
                type="text"
                className="mono"
                value={host}
                onChange={(e) => setHost(e.target.value)}
                placeholder="10.24.0.88 或 gpu.internal"
              />
            </label>

            <label className="field">
              SSH 端口
              <input
                type="number"
                min={1}
                max={65535}
                className="mono"
                value={port}
                onChange={(e) => setPort(e.target.value)}
                placeholder="22"
              />
            </label>
          </div>

          <div className="grid">
            <label className="field">
              私钥路径（可选）
              <input
                type="text"
                className="mono"
                value={identityFile}
                onChange={(e) => setIdentityFile(e.target.value)}
                placeholder="~/.ssh/id_ed25519"
              />
            </label>

            <label className="field">
              跳板机 ProxyJump（可选）
              <input
                type="text"
                className="mono"
                value={proxyJump}
                onChange={(e) => setProxyJump(e.target.value)}
                placeholder="bastion@jump.example.com"
              />
            </label>
          </div>

          <RemotePathField
            label="默认仓库路径（可选）"
            connection={{
              host: host.trim(), username: username.trim(), port: Number(port),
              identity_file: identityFile.trim() || null, proxy_jump: proxyJump.trim() || null,
            }}
            value={defaultCwd}
            onChange={setDefaultCwd}
            placeholder="/home/user/repo"
          />

          <div className="field-block">
            <span className="field-label">默认智能体</span>
            <div className="agent-seg" role="radiogroup" aria-label="默认智能体">
              {AGENT_ORDER.map((agent) => {
                const active = defaultAgent === agent;
                return (
                  <button
                    key={agent}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`agent-seg-btn ${active ? 'active' : ''}`}
                    onClick={() => setDefaultAgent(agent)}
                  >
                    <AgentIcon agent={agent} size={15} />
                    <span>{AGENT_META[agent].label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="remote-cli-grid">
            <label className="field">
              Claude 命令
              <input
                type="text"
                className="mono"
                value={claudeBin}
                onChange={(e) => setClaudeBin(e.target.value)}
                placeholder="claude"
              />
            </label>

            <label className="field">
              Codex 命令
              <input
                type="text"
                className="mono"
                value={codexBin}
                onChange={(e) => setCodexBin(e.target.value)}
                placeholder="codex"
              />
            </label>

            <label className="field">
              Antigravity 命令
              <input
                type="text"
                className="mono"
                value={agyBin}
                onChange={(e) => setAgyBin(e.target.value)}
                placeholder="agy"
              />
            </label>
          </div>

          <div className="actions">
            <button type="button" className="btn" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn primary" disabled={saving}>
              {saving ? '保存中…' : mode === 'edit' ? '保存修改' : '保存并检查'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
