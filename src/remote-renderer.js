'use strict'
const hub = window.remoteHub
const workbench = window.AIHubWorkbench
const $ = id => document.getElementById(id)
const sessions = new Map(), terminals = new Map(), states = new Map()
// A proportional CJK font before Menlo makes xterm measure W ~12px but i
// ~3px, then allocate that wide W cell to every letter. Keep Latin monospace;
// the browser can still choose a CJK fallback for glyphs Menlo doesn't contain.
const TERMINAL_FONT = 'Menlo, Monaco, "SF Mono", Consolas, "Liberation Mono", monospace'
const savedFontSize = Number(localStorage.getItem('terminal-font-size'))
let terminalFontSize = Number.isInteger(savedFontSize) && savedFontSize >= 11 && savedFontSize <= 24 ? savedFontSize : 14
let active = null, hosts = [], upload = null, toastTimer, info, busy = false, initialized = false
const statusNames = { detached: '未连接', connecting: '连接中', reconnecting: '等待恢复', attached: '传输运行中', connected: '已连接', blocked: '需要处理', missing: '会话不存在', stopped: '已停止', failed: '创建失败', creating: '创建中' }
// Toasts may carry explicit choices (e.g. a local-only pasted path); nothing
// happens unless one is clicked.
function toast(message, actions = []) {
  const box = $('toast'); box.replaceChildren(node('span', message)); box.hidden = false
  for (const a of actions) {
    const b = node('button', a.label, 'toast-action')
    b.onclick = () => { box.hidden = true; action(a.action) }
    box.append(b)
  }
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { box.hidden = true }, actions.length ? 20000 : 6000)
}
window.AIHubToast = toast
async function action(fn) { try { return await fn() } catch (e) { toast(e.message); return null } }
function node(tag, content, className) { const el = document.createElement(tag); if (content != null) el.textContent = content; if (className) el.className = className; return el }
function selected() { return sessions.get(active) }
// Devices: "local" is this Mac (local tmux), everything else an ssh-config Host.
const LOCAL = 'local'
const hostInfo = alias => hosts.find(h => h.alias === alias)
function deviceLabel(alias) { return alias === LOCAL ? `本机 · ${hostInfo(LOCAL)?.hostname || '这台 Mac'}` : alias }
function fillHosts(select, preferred) {
  select.replaceChildren()
  if (!hosts.length) { const empty = node('option', '没有可用设备，请检查本机后端'); empty.value = ''; select.append(empty); return }
  for (const h of hosts) { const opt = node('option', h.local ? `${deviceLabel(LOCAL)} · 本地终端` : `${h.alias} · ${h.user || ''}${h.platform === 'windows' ? ' · Windows（仅SSH）' : ''}`); opt.value = h.alias; select.append(opt) }
  if (hosts.some(h => h.alias === preferred)) select.value = preferred
}
// Background sessions that produced real output since they were last viewed.
const unread = new Set(), unreadBytes = new Map()
let listFrame = 0
function scheduleList() { cancelAnimationFrame(listFrame); listFrame = requestAnimationFrame(renderList) }
function noteOutput(id, data) {
  if (id === active || unread.has(id) || !sessions.has(id) || sessions.get(id).companionOf) return
  // Ignore tmux status-line ticks: count visible text only, over a threshold.
  const text = data.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)|\x1b./g, '').replace(/\s+/g, '')
  const total = (unreadBytes.get(id) || 0) + text.length
  unreadBytes.set(id, total)
  if (total > 400) { unread.add(id); scheduleList() }
}
function deviceMenu(host) {
  const pick = () => { if (hosts.some(h => h.alias === host)) $('host').value = host }
  return [
    { label: `在 ${deviceLabel(host)} 新建会话`, action: () => showCreate(host) },
    { label: '检查环境', action: () => { pick(); return showProbe() } },
    { label: '发现已有 tmux 会话', action: () => { pick(); return discover() } },
    host === LOCAL ? null : '-',
    host === LOCAL ? null : { label: '复制 SSH 命令', action: () => copyText(`ssh ${host}`, ' SSH 命令') }
  ]
}
function renderList() {
  const filter = $('filter').value.toLowerCase()
  const devices = new Map()
  for (const s of sessions.values()) {
    if (s.companionOf) continue // right-hand terminals belong to their session
    if (filter && ![s.name,s.host,deviceLabel(s.host),s.cwd,s.tool,s.group].join(' ').toLowerCase().includes(filter)) continue
    if (!devices.has(s.host)) devices.set(s.host, [])
    devices.get(s.host).push(s)
  }
  const rank = h => h === LOCAL ? -1 : (i => i < 0 ? 1e6 : i)(hosts.findIndex(x => x.alias === h))
  const list = $('session-list'), scroll = list.scrollTop
  list.replaceChildren()
  for (const host of [...devices.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))) {
    const items = devices.get(host).sort((a, b) => (a.group || '').localeCompare(b.group || '') || (a.createdAt || 0) - (b.createdAt || 0))
    const online = items.filter(s => states.get(s.id) === 'connected').length
    const head = node('div', null, 'group-title device'); head.dataset.host = host
    const add = node('button', '＋', 'icon-btn device-add'); add.title = `在 ${deviceLabel(host)} 新建会话`; add.setAttribute('aria-label', add.title)
    add.onclick = e => { e.stopPropagation(); showCreate(host) }
    head.append(node('span', deviceLabel(host), 'device-name'), node('small', `${items.length}${online ? ` · ${online} 在线` : ''}`), add)
    head.oncontextmenu = e => AIHubMenu.open(e, deviceMenu(host))
    list.append(head)
    for (const s of items) {
      const card = node('button', null, `session-card${s.id === active ? ' active' : ''}${unread.has(s.id) ? ' unread' : ''}`)
      card.dataset.id = s.id
      const title = node('b', s.name), meta = node('span', `${s.tool.toUpperCase()}${s.owned ? '' : ' · 导入'}`)
      if (s.group) meta.append(node('em', s.group, 'group-tag'))
      if (s.squadInstance || /^claudesquad_/.test(s.tmux || '')) meta.append(node('em', 'Squad 实例', 'group-tag'))
      if (s.launch?.danger) { const tag = node('em', '完全权限', 'launch-tag'); tag.title = commandLine(s.tool, s.launch.args); meta.append(tag) }
      const path = node('small', s.cwd)
      const dot = node('i', null, 'dot' + (states.get(s.id) === 'connected' ? ' online' : ''))
      title.prepend(dot); card.append(title,meta,path)
      if (unread.has(s.id)) title.append(node('span', '新输出', 'unread-tag'))
      card.addEventListener('click', () => select(s.id))
      card.addEventListener('contextmenu', e => AIHubMenu.open(e, sessionMenu(s)))
      list.append(card)
    }
  }
  list.scrollTop = scroll
}
function sessionMenu(s) {
  const online = ['connected', 'attached', 'connecting', 'reconnecting'].includes(states.get(s.id))
  const attach = s.tmux ? `${s.transport === 'udp' ? 'tssh --udp' : 'ssh'} -t ${s.host} 'tmux attach -t =${s.tmux}'` : ''
  return [
    { label: '打开', action: () => select(s.id) },
    { label: '连接', disabled: online || ['stopped'].includes(s.status), action: async () => { await select(s.id); if (!online) await hub.connect(s.id) } },
    s.host !== LOCAL ? { label: '使用 SSH TCP 重新连接（不重建任务）', disabled: s.status === 'stopped', action: async () => { await hub.connect(s.id, 'ssh'); await reload(); await select(s.id) } } : null,
    { label: '恢复会话（重建 tmux 并接上原对话）', disabled: online || !revivable(s), action: async () => { await select(s.id); await reviveSession(s.id) } },
    { label: '断开（远端 agent 保留）', disabled: !online, action: () => hub.disconnect(s.id) },
    { label: '检查 / 清理终端连接（保留任务）', action: async () => { const r = await hub.terminalClients(s.id); if (!r.count) { toast('没有找到该任务的终端客户端'); return } if (!window.confirm(`「${s.name}」有 ${r.count} 个终端连接。断开这些连接？其他正在查看此任务的窗口也会断开，但任务和 tmux 会话保持运行。`)) return; const result = await hub.detachTerminalClients(s.id, r.pids); toast(`已断开 ${result.count} 个终端连接；任务保留`); await reload() } },
    '-',
    { label: '重命名…', action: () => renameSession(s, 'name') },
    { label: '修改分组…', action: () => renameSession(s, 'group') },
    '-',
    { label: '复制远端目录', action: () => copyText(s.cwd, '远端目录') },
    { label: '复制 scp 地址', action: () => copyText(`${s.host}:${s.cwd}`, ' scp 地址') },
    { label: '复制终端附着命令', disabled: !attach, action: () => copyText(attach, '附着命令') },
    { label: '复制 agent 启动命令', disabled: s.tool === 'shell' || !s.owned, action: () => copyText(commandLine(s.tool, s.launch?.args), '启动命令') },
    '-',
    isTask(s) ? { label: '结束任务…（停止 / 清理 / 推送并开 PR）', danger: true, action: () => endTask(s) } : null,
    isTask(s) ? null : { label: s.owned ? '停止远端 agent…' : '结束这个 tmux 会话（导入）…', danger: true, disabled: !s.tmux || s.status === 'stopped', action: () => stopSession(s.id) },
    { label: '从本机列表移除…', danger: true, action: () => forgetSession(s.id) }
  ]
}
// Plain-text copies of the session's tmux pane — only on explicit request.
async function copyRecentOutput(s) {
  const r = await hub.capture(s.id, 3000)
  await hub.copy(r.text)
  toast(`已复制${r.alternate ? '当前屏幕' : '最近输出'}（${r.text.split('\n').length} 行）${r.alternate ? '：该程序使用全屏界面，更早的内容在程序自己的滚动里' : ''}`)
}
async function showHistory(s) {
  const r = await hub.capture(s.id, 20000)
  workbench.openText(`${s.name} · 终端历史`, r.text, r.alternate ? '全屏程序：仅当前屏幕' : `最近 ${r.text.split('\n').length} 行`)
}
async function copyText(text, what) { await hub.copy(text); toast(`已复制${what}：${text}`) }
async function renameSession(s, field) {
  const value = window.prompt(field === 'name' ? '会话名称' : '分组（留空为未分组）', field === 'name' ? s.name : (s.group || ''))
  if (value == null) return
  if (field === 'name' && !value.trim()) throw new Error('名称不能为空')
  await hub.rename(s.id, field === 'name' ? value.trim() : s.name, field === 'group' ? value.trim() : (s.group || ''))
  await reload()
}
function updateToolbar() {
  const s = selected(), status = s ? states.get(s.id) || s.status || 'detached' : 'detached'
  $('session-name').textContent = s?.name || '你的 tmux / AI 工作台'
  $('session-host').textContent = s ? `${s.host === LOCAL ? '本机' : s.host} / ${s.tool.toUpperCase()} / TMUX${s.launch?.danger ? ' / 完全权限' : ''}` : 'LOCAL CONTROL / TMUX ON ANY DEVICE'
  $('session-host').title = s?.launch?.args?.length ? commandLine(s.tool, s.launch.args) : ''
  $('connection').textContent = statusNames[status] || status
  $('connection').classList.toggle('online', status === 'connected')
  $('connect').textContent = s && ['failed', 'creating'].includes(s.status) ? '恢复并连接' : canRevive(s) ? '恢复会话' : '连接'
  $('connect').title = canRevive(s) ? '在原目录重建 tmux 会话，并让 agent 接上之前的对话' : ''
  // While booting from cache the record may be stale: show it, but no actions yet.
  const booting = document.body.classList.contains('booting')
  $('terminal-focus').disabled = !s || booting
  for (const id of ['connect','disconnect','forget','attach']) $(id).disabled = !s || booting
  $('stop').disabled = booting || !s || !s.tmux || s.status === 'stopped'
  $('stop').textContent = isTask(s) ? '结束任务…' : s && !s.owned ? '结束会话' : '停止远端'
  $('stop').title = s && !s.owned ? '导入的 tmux 会话：确认后结束它（会终止其中的 agent）' : ''
  // The cwd is ellipsized from the left (rtl); LRM marks keep "/" where it belongs.
  $('remote-cwd').textContent = s?.cwd ? `\u200e${s.cwd}\u200e` : '本机仅负责显示与管理'; $('remote-cwd').title = s?.cwd || ''
}
function ensureTerminal(id, parent = $('terminal-deck')) {
  if (terminals.has(id)) return terminals.get(id)
  const el = node('div', null, 'remote-terminal'); el.dataset.id = id; parent.append(el)
  const term = new Terminal({ cursorBlink: true, fontSize: terminalFontSize, fontFamily: TERMINAL_FONT,
    fontWeight: 'normal', fontWeightBold: 'bold', letterSpacing: 0, lineHeight: 1.2, scrollback: 50000,
    // When the CLI / tmux grabs the mouse, ⌥-drag still makes a normal text selection (⌘C copies it).
    macOptionClickForcesSelection: true,
    allowProposedApi: true, theme: { background: '#0b0c0e', foreground: '#eceef2', cursor: '#f0703a', selectionBackground: '#f0703a66' } })
  const fit = new FitAddon.FitAddon(); term.loadAddon(fit)
  try { term.loadAddon(new Unicode11Addon.Unicode11Addon()); term.unicode.activeVersion = '11' } catch {}
  term.open(el)
  term.attachCustomKeyEventHandler(e => {
    if ((e.metaKey || (e.ctrlKey && e.shiftKey)) && e.key.toLowerCase() === 'c' && term.hasSelection()) {
      if (e.type === 'keydown') { e.preventDefault(); action(() => copyText(term.getSelection(), '选中文本')) }
      return false
    }
    return true
  })
  const item = { term, fit, el, restored: false, resizeTimer: null }; terminals.set(id, item)
  // OSC 52: tmux copy-mode (drag / y) sends the copied text here → Mac clipboard.
  // Ignored during history replay and for terminals not on screen.
  term.parser.registerOscHandler(52, data => {
    const i = data.indexOf(';'), payload = i < 0 ? '' : data.slice(i + 1)
    if (!payload || payload === '?' || item.replaying || (id !== active && id !== sideTerm) || document.visibilityState !== 'visible') return true
    try {
      const bytes = Uint8Array.from(atob(payload), c => c.charCodeAt(0))
      if (bytes.length > 4 * 1024 * 1024) return true
      const text = new TextDecoder().decode(bytes)
      hub.copy(text).then(() => toast(`已复制到本机剪贴板（${text.length} 字）`), e => toast(e.message))
    } catch {}
    return true
  })
  // xterm emits both keystrokes and automatic replies to terminal queries.
  // Never answer while replaying history, and only from a visible page, so a
  // reload or a second tab cannot inject stray replies into the remote CLI.
  // Apps like Claude Code turn on "report every mouse move" (1003 + SGR). Send
  // only the latest motion per ~50 ms; clicks / keys go out at once, and a
  // pending hover position is dropped when real input arrives.
  let motion = null, motionTimer = null
  const send = data => hub.write(id, data).catch(() => {})
  term.onData(data => {
    if (item.replaying || document.visibilityState !== 'visible') return
    const m = /^\x1b\[<(\d+);\d+;\d+[Mm]$/.exec(data)
    if (m && (Number(m[1]) & 32)) {
      motion = data
      if (!motionTimer) motionTimer = setTimeout(() => { motionTimer = null; if (motion) { send(motion); motion = null } }, 50)
      return
    }
    if (motion && !m) motion = null   // hover position is stale once a key is pressed
    if (motion) { send(motion); motion = null }  // keep a drag's last point before the release
    send(data)
  })
  // Dragging a pane edge refits every frame; send the PTY only the settled size
  // so the remote tmux/CLI does not redraw dozens of times per drag.
  term.onResize(({ cols, rows }) => {
    clearTimeout(item.resizeTimer)
    item.resizeTimer = setTimeout(() => hub.resize(id, cols, rows).catch(() => {}), 90)
  })
  return item
}
// Synchronized output (DEC 2026): xterm.js 5.5 does not implement it, so hold
// everything between "begin" and "end" and hand xterm the whole frame at once.
// tmux emits these markers because we attach with -T sync.
const BSU = '\x1b[?2026h', ESU = '\x1b[?2026l'
function heldPrefix(data, marker) {
  for (let k = Math.min(data.length, marker.length - 1); k > 0; k--) if (data.endsWith(marker.slice(0, k))) return k
  return 0
}
function flushSync(item) { clearTimeout(item.syncTimer); if (item.sync) item.term.write(item.sync); item.sync = null }
function feed(item, chunk) {
  let data = (item.held || '') + chunk, out = ''
  item.held = ''
  while (data) {
    if (item.sync == null) {
      const i = data.indexOf(BSU)
      if (i < 0) { const k = heldPrefix(data, BSU); out += data.slice(0, data.length - k); item.held = data.slice(data.length - k); break }
      out += data.slice(0, i + BSU.length); data = data.slice(i + BSU.length)
      item.sync = ''; clearTimeout(item.syncTimer)
      item.syncTimer = setTimeout(() => flushSync(item), 120) // never hold a frame longer than this
    } else {
      const j = data.indexOf(ESU)
      if (j < 0) {
        const k = heldPrefix(data, ESU); item.sync += data.slice(0, data.length - k); item.held = data.slice(data.length - k)
        if (item.sync.length > 1048576) { out += item.sync; item.sync = ''; }
        break
      }
      out += item.sync + data.slice(0, j + ESU.length); data = data.slice(j + ESU.length)
      item.sync = null; clearTimeout(item.syncTimer)
    }
  }
  if (out) item.term.write(out)
}
let fitFrame = 0
function fitActive() {
  cancelAnimationFrame(fitFrame)
  fitFrame = requestAnimationFrame(() => {
    const t = active && terminals.get(active); if (t && !$('terminal-deck').hidden) { try { t.fit.fit() } catch {} }
    const side = sideTerm && terminals.get(sideTerm); if (side && side.el.offsetParent) { try { side.fit.fit() } catch {} }
  })
}
// ---- right-hand "终端" tab: a shell in the selected session's directory ----
// Its own Catmux tmux session on the same device (created on first open, kept
// across disconnects, ended together with the session).
let sideTerm = null, sideSeq = 0
async function restoreTerminal(id, terminal) {
  terminal.el.classList.add('restoring')
  const snapshot = await action(() => hub.snapshot(id))
  if (snapshot) {
    flushSync(terminal); terminal.held = ''
    terminal.term.reset(); terminal.replaying = true
    await new Promise(resolve => terminal.term.write(snapshot.data, resolve))
    terminal.replaying = false; terminal.restored = true
    states.set(id, snapshot.status)
    if (snapshot.status === 'connected' && snapshot.data && hub.redraw) { if (await hub.redraw(id).catch(() => false)) await new Promise(r => setTimeout(r, 160)) }
  }
  terminal.el.classList.remove('restoring')
}
function sideNote(text) { $('side-term-note').textContent = text; $('side-term-note').hidden = !text }
function updateSideBar() {
  const c = sideTerm && sessions.get(sideTerm), status = c ? states.get(c.id) || 'detached' : null
  $('side-term-status').textContent = c ? `\u200e${statusNames[status] || status} · ${c.host === LOCAL ? '本机' : c.host}:${c.cwd}\u200e` : ''
  $('side-term-status').title = c?.cwd || ''
  $('side-term-reconnect').hidden = !c || ['connected', 'connecting', 'attached', 'reconnecting'].includes(status)
}
async function openSideTerminal(s) {
  const my = ++sideSeq, deck = $('side-term-deck')
  sideTerm = null; updateSideBar()
  for (const el of deck.children) el.classList.remove('active')
  if (!s || s.companionOf) { sideNote('选择左侧会话后，在这里打开它所在目录的终端。'); return }
  if (s.status === 'stopped') { sideNote('会话已停止，不能打开它目录里的终端。'); return }
  sideNote(`正在 ${deviceLabel(s.host)} 上打开 ${s.cwd} 的终端…`)
  let c
  try { c = await hub.companion(s.id) } catch (e) { if (my === sideSeq) sideNote('打开终端失败：' + e.message); return }
  if (my !== sideSeq) return
  sessions.set(c.id, c)
  const t = ensureTerminal(c.id, deck)
  for (const el of deck.children) el.classList.toggle('active', el === t.el)
  sideNote(''); sideTerm = c.id; updateSideBar()
  try { t.fit.fit() } catch {}
  if (!t.restored) await restoreTerminal(c.id, t)
  if (my !== sideSeq) return
  if (states.get(c.id) !== 'connected') await action(() => hub.connect(c.id))
  updateSideBar(); fitActive(); t.term.focus()
}
function closeSideTerminal() { sideSeq++; sideTerm = null; updateSideBar() }
$('side-term-reconnect').onclick = () => action(async () => { if (sideTerm) { await (states.get(sideTerm) === 'missing' ? hub.revive(sideTerm) : hub.connect(sideTerm)); terminals.get(sideTerm)?.term.focus() } })
function updateFontControls() {
  $('terminal-font-size').textContent = `${terminalFontSize} px`
  $('terminal-font-smaller').disabled = terminalFontSize <= 11
  $('terminal-font-larger').disabled = terminalFontSize >= 24
}
function setTerminalFontSize(value) {
  terminalFontSize = Math.max(11, Math.min(24, Math.round(value)))
  localStorage.setItem('terminal-font-size', String(terminalFontSize))
  for (const {term} of terminals.values()) term.options.fontSize = terminalFontSize
  updateFontControls(); requestAnimationFrame(fitActive)
  terminals.get(active)?.term.focus()
}
function toggleTerminalFocus() {
  if (!selected()) return
  workbench.toggleFocus(); fitActive()
  terminals.get(active)?.term.focus()
}
async function select(id) {
  active = id; unread.delete(id); unreadBytes.delete(id)
  const s = selected(); if (!s) return
  if (hosts.some(h => h.alias === s.host)) { $('host').value = s.host; localStorage.setItem('last-host', s.host) }
  // Show the deck before creating/sizing the terminal: xterm measures its real
  // size first, so history is laid out once and the PTY is not resized again.
  $('welcome').hidden = true; $('terminal-deck').hidden = false
  const terminal = ensureTerminal(id)
  for (const [key,t] of terminals) if (t.el.parentNode === $('terminal-deck')) t.el.classList.toggle('active', key === id)
  renderList(); updateToolbar(); workbench.setSession(s)
  try { terminal.fit.fit() } catch {}
  if (hub.snapshot && !terminal.restored) {
    // Replay history invisibly, then let tmux repaint once, then reveal.
    terminal.el.classList.add('restoring')
    const snapshot = await action(() => hub.snapshot(id))
    if (snapshot) {
      flushSync(terminal); terminal.held = ''
      terminal.term.reset(); terminal.replaying = true
      await new Promise(resolve => terminal.term.write(snapshot.data, resolve))
      terminal.replaying = false
      states.set(id, s.recoveryError && snapshot.status === 'detached' ? 'blocked' : snapshot.status)
      $('status-detail').textContent = s.recoveryError || snapshot.detail || s.error || ''
      terminal.restored = true
      if (snapshot.status === 'connected' && snapshot.data && hub.redraw) {
        if (await hub.redraw(id).catch(() => false)) await new Promise(r => setTimeout(r, 160))
      }
    }
    terminal.el.classList.remove('restoring')
    if (active === id) { renderList(); updateToolbar() }
  }
  fitActive()
  localStorage.setItem('active-session', id)
  if ((!states.has(id) || states.get(id) === 'detached') && s.status !== 'stopped' && s.status !== 'failed') await action(() => hub.connect(id))
}
async function reload() {
  const list = await hub.sessions(); sessions.clear()
  for (const s of list) sessions.set(s.id, s)
  // Terminals whose record is gone (e.g. a right-hand shell ended with its session).
  for (const [id, t] of terminals) if (!sessions.has(id)) { t.term.dispose(); t.el.remove(); terminals.delete(id); states.delete(id); if (sideTerm === id) { sideTerm = null; sideNote('终端已结束。'); updateSideBar() } }
  cacheSessions(); renderList(); updateToolbar()
  const s = selected()
  // Status can change after recovery; refresh the side panel's availability.
  if (s && workbench.usableChanged?.(s)) workbench.setSession(s)
}
// Recent remote projects per host, newest first (local browser only).
function recentProjects(host) {
  let list = []
  try { list = JSON.parse(localStorage.getItem('recent-projects:' + host) || '[]') } catch {}
  const last = localStorage.getItem('last-project:' + host)
  const fromSessions = [...sessions.values()].filter(s => s.host === host && s.project).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map(s => s.project)
  return [...new Set([...(last ? [last] : []), ...list, ...fromSessions])].filter(p => typeof p === 'string' && p.startsWith('/')).slice(0, 8)
}
function rememberProject(host, project) {
  try { localStorage.setItem('recent-projects:' + host, JSON.stringify([project, ...recentProjects(host).filter(p => p !== project)].slice(0, 8))) } catch {}
}
const projectInput = AIHubPathInput.attach({ input: $('create-project'), list: $('project-suggest'), hint: $('project-hint'), hub,
  host: () => $('create-host').value, recent: () => recentProjects($('create-host').value), onState: projectState })
// A non-Git directory can still run an agent, just without a worktree: untick it
// automatically (and tick it again if the user then picks a Git repository).
function projectState(st) {
  const box = $('create-worktree')
  if (box.disabled || !st.exists) return
  if (!st.git && box.checked) { box.checked = false; box.dataset.auto = '1'; scheduleBranches(); updateWorktreeHint() }
  else if (st.git && !box.checked && box.dataset.auto) { box.checked = true; delete box.dataset.auto; scheduleBranches(); updateWorktreeHint() }
}
function updateWorktreeHint() {
  const box = $('create-worktree')
  $('worktree-hint').textContent = box.disabled ? '远程 shell 不自动创建 worktree，目录不必是 Git 仓库。'
    : box.checked ? '会在远端私有目录创建工作副本；不移动、重置原项目。需要目录是 Git 仓库（不会自动 git init）。'
    : box.dataset.auto ? '这个目录不是 Git 仓库：将直接在该目录运行，不创建独立 worktree。'
    : '直接在该目录运行，agent 的修改直接落在原目录。'
}
function updateTransport() {
  const sel = $('create-transport'), local = $('create-host').value === LOCAL
  const previous = sel.value, device = hostInfo($('create-host').value)
  if (sel.dataset.host === $('create-host').value) return
  sel.dataset.host = $('create-host').value
  sel.replaceChildren()
  const options = local ? [['local', '本机直接运行 · 本地 tmux']] : [['ssh', 'SSH TCP · 通用连接'], ...(info?.tssh ? [['udp', 'tssh UDP · 自动漫游']] : [])]
  for (const [value, label] of options) { const o = node('option', label); o.value = value; sel.append(o) }
  if (!local) sel.value = device?.transport || (info?.tssh && !device?.managed ? 'udp' : 'ssh')
  if (!local && !device?.managed && previous === 'ssh') sel.value = 'ssh'
  sel.disabled = local
}
function showCreate(host) {
  const requested = typeof host === 'string' ? host : $('host').value
  if (hostInfo(requested)?.platform === 'windows') { toast('该设备是原生 Windows，仅支持 SSH 认证配置。Catmux 任务请连接 WSL/Linux 的 SSH 服务。'); return }
  if (busy) return
  $('create-submit').disabled = false
  $('create-form').dataset.requestId = crypto.randomUUID()
  if (!initialized || !hosts.length) { toast('设备列表尚未就绪。请先检查本机后端并刷新 SSH 配置。'); return }
  fillHosts($('create-host'), typeof host === 'string' ? host : $('host').value || info?.initialHost)
  updateTransport()
  $('create-project').value = selected()?.project || localStorage.getItem('last-project:' + $('create-host').value) || info?.initialProject || ''
  $('create-error').textContent = ''; $('create-dialog').showModal(); $('create-name').focus()
  if ($('create-worktree').dataset.auto) { $('create-worktree').checked = true; delete $('create-worktree').dataset.auto; updateWorktreeHint() }
  projectInput.prefetch(); projectInput.refresh()
  $('create-save-project').checked = false; delete $('create-target').dataset.touched; delete $('create-base').dataset.touched; scheduleBranches()
  $('create-save-default').checked = false; fillLaunch(true)
}
// ---- launch arguments: permission preset + extra args passed through as argv ----
let launchConfig = null
function splitArgs(text) {
  const out = []; let cur = '', quote = null, has = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) { if (c === quote) quote = null; else if (c === '\\' && quote === '"' && i + 1 < text.length) cur += text[++i]; else cur += c; continue }
    if (c === '"' || c === "'") { quote = c; has = true; continue }
    if (c === '\\' && i + 1 < text.length) { cur += text[++i]; has = true; continue }
    if (/\s/.test(c)) { if (cur || has) { out.push(cur); cur = ''; has = false } continue }
    cur += c
  }
  if (quote) throw new Error('额外参数的引号没有闭合')
  if (cur || has) out.push(cur)
  return out
}
const shellWord = a => /^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`
function commandLine(tool, args) { return [tool, ...(args || [])].map(shellWord).join(' ') }
function fillLaunch(reset) {
  const tool = $('create-tool').value, presets = launchConfig?.presets?.[tool] || [{ key: 'default', label: '默认', args: [] }]
  const select = $('create-preset'), previous = select.value
  select.replaceChildren()
  for (const p of presets) { const o = node('option', p.label); o.value = p.key; select.append(o) }
  const d = launchConfig?.defaults?.[tool] || { preset: 'default', extra: [] }
  select.value = !reset && presets.some(p => p.key === previous) ? previous : d.preset
  if (reset) $('create-args').value = d.extra.map(shellWord).join(' ')
  $('launch-block').hidden = tool === 'shell'
  updateLaunchPreview()
}
function currentLaunch() {
  const tool = $('create-tool').value, preset = (launchConfig?.presets?.[tool] || []).find(p => p.key === $('create-preset').value)
  const extra = splitArgs($('create-args').value)
  const args = [...(preset?.args || []), ...extra]
  return { tool, preset: preset?.key || 'default', extra, args, danger: !!preset?.danger || extra.some(a => /^--(dangerously|yolo)/.test(a)) }
}
function updateLaunchPreview() {
  const box = $('launch-preview')
  if ($('create-tool').value === 'shell') { box.textContent = ''; return }
  try {
    const l = currentLaunch()
    box.replaceChildren(node('span', '远端执行：', 'muted-label'), node('code', commandLine(l.tool, l.args)))
    box.className = 'launch-preview' + (l.danger ? ' danger' : '')
    if (l.danger) box.append(node('small', 'agent 可不经确认在远端执行任意命令、修改任意文件。建议保持“独立 git worktree”。'))
  } catch (e) { box.replaceChildren(node('small', e.message)); box.className = 'launch-preview error' }
}
// ---- worktree start branch / PR target (per-project defaults) ----
let branchSeq = 0, branchTimer = null
function branchBlockVisible() { return !$('create-worktree').disabled && $('create-worktree').checked }
function scheduleBranches() { clearTimeout(branchTimer); branchTimer = setTimeout(loadBranches, 350) }
async function loadBranches() {
  const block = $('branch-block'); block.hidden = !branchBlockVisible()
  if (block.hidden) return
  const host = $('create-host').value, project = $('create-project').value.trim(), my = ++branchSeq, hint = $('branch-hint'), select = $('create-base')
  if (!/^(\/|~(\/|$))/.test(project)) { hint.textContent = '填写项目路径后读取分支'; hint.className = 'path-hint'; return }
  hint.textContent = `正在读取 ${host === 'local' ? '本机' : host}:${project} 的分支…`; hint.className = 'path-hint busy'
  try {
    const r = await hub.branches(host, project)
    if (my !== branchSeq) return
    const previous = select.value
    select.replaceChildren()
    const head = node('option', `当前检出：${r.current || '（detached HEAD）'}`); head.value = ''; select.append(head)
    const group = (label, items) => { if (!items.length) return; const g = document.createElement('optgroup'); g.label = label; for (const b of items) { const o = node('option', b.name); o.value = b.name; o.title = `${b.sha} ${b.subject}`; g.append(o) } select.append(g) }
    group('本地分支', r.local); group('远端跟踪分支', r.remote)
    const names = new Set([...r.local, ...r.remote].map(b => b.name))
    // Keep a start branch the user picked by hand if the new list still has it.
    const picked = select.dataset.touched && previous
    select.value = picked && names.has(picked) ? picked : r.defaults.base && names.has(r.defaults.base) ? r.defaults.base : ''
    $('create-target-list').replaceChildren(...[...new Set([...r.local.map(b => b.name), ...r.remote.map(b => b.name.replace(/^origin\//, ''))])].slice(0, 200).map(n => { const o = document.createElement('option'); o.value = n; return o }))
    if (!$('create-target').dataset.touched) $('create-target').value = r.defaults.prTarget || ''
    updateBranchHint()
  } catch (e) {
    if (my !== branchSeq) return
    hint.textContent = e.message.replace(/^MOUNT:/, ''); hint.className = 'path-hint ' + (/^MOUNT:/.test(e.message) ? 'warn' : 'error')
  }
}
function updateBranchHint() {
  const base = $('create-base').value, target = $('create-target').value.trim(), hint = $('branch-hint')
  hint.textContent = `从 ${base || '当前检出的分支'} 创建 aihub/<任务ID>${target ? `；结束时 PR 合并到 ${target}` : '；未设置 PR 目标分支（结束时可再选）'}`
  hint.className = 'path-hint ok'
}
function updateMode() {
  const disabled = $('create-tool').value === 'shell'
  $('create-worktree').disabled = disabled
  scheduleBranches()
  updateWorktreeHint()
}
async function create(event) {
  event.preventDefault(); if (busy || $('create-submit').disabled || !$('create-dialog').open) return
  busy = true; $('create-submit').disabled = true; $('create-error').textContent = ''
  const opts = { requestId: $('create-form').dataset.requestId, name: $('create-name').value.trim(), host: $('create-host').value, project: $('create-project').value.trim(),
    tool: $('create-tool').value, mode: 'direct', transport: $('create-transport').value,
    group: $('create-group').value.trim(), worktree: !$('create-worktree').disabled && $('create-worktree').checked }
  let launch = null
  if (opts.tool !== 'shell') {
    try { launch = currentLaunch() } catch (e) { $('create-error').textContent = e.message; busy = false; $('create-submit').disabled = false; return }
    opts.preset = launch.preset; opts.extra = launch.extra
    if (opts.worktree) {
      opts.base = $('create-base').value
      const t = $('create-target').value.trim(); if (t) opts.prTarget = t
      opts.saveProjectDefaults = $('create-save-project').checked
    }
  }
  let submitted = false
  try {
    if (launch && $('create-save-default').checked) launchConfig = await hub.setLaunchDefault(launch.tool, launch.preset, launch.extra)
    submitted = true
    const s = await hub.create(opts); localStorage.setItem('last-project:' + s.host, s.project); rememberProject(s.host, s.project)
    await reload(); $('create-dialog').close(); await select(s.id); toast('Agent 已在远端创建；关闭本机窗口不会停止它')
  } catch (e) {
    $('create-error').textContent = `${e.message}\n创建可能已部分完成。请勿重复创建；点“取消”，选择左侧这条记录，再点“恢复并连接”。只核对并连接原会话，不重建 agent。`
    await reload()
  }
  finally { busy = false; $('create-submit').disabled = submitted }
}
// Remote reads can take a while over a relayed connection: show that we are working.
function waiting(el, text) {
  const start = Date.now()
  const paint = () => { const s = Math.round((Date.now() - start) / 1000); el.textContent = s < 2 ? text : `${text}（已等待 ${s} 秒${s >= 6 ? ' · 网络较慢，可能正经 Tailscale 中转' : ''}）` }
  paint(); const timer = setInterval(paint, 1000)
  return () => clearInterval(timer)
}
async function showProbe() {
  $('info-title').textContent = `${deviceLabel($('host').value)} · 环境（不检查模型与登录）`; $('info-dialog').showModal()
  const done = waiting($('info-content'), '检查登录 shell 的可执行路径…')
  const r = await action(() => hub.probe($('host').value)); done()
  if (!r) { $('info-content').textContent = '连接检查失败；没有修改任何远端配置。'; return }
  $('info-content').replaceChildren(node('pre',`${r.os} / ${r.arch}\n${r.tmuxVersion || '未安装 tmux'}\n\n${Object.entries(r.tools).map(([t,p]) => `${t.padEnd(9)} ${p || '未安装'}`).join('\n')}\n\n模型配置、登录状态、请求均未检查。`))
}
async function discover() {
  const host = $('host').value
  $('info-title').textContent = `${deviceLabel(host)} · 已有 tmux 会话`; $('info-dialog').showModal()
  const done = waiting($('info-content'), '读取会话元数据…')
  const list = await action(() => hub.discover(host)); done(); $('info-content').replaceChildren()
  if (!list) { $('info-content').textContent = '无法连接；没有创建或停止远端会话。'; return }
  if (!list.length) $('info-content').textContent = '没有运行中的 tmux 会话。'
  for (const s of list) {
    const row = node('div',null,'discovered'), text = node('div'), button = node('button','加入本机列表')
    text.append(node('b',s.name),node('small',`${s.command}${s.dead ? ' · 已退出' : ' · 运行中'} / ${s.cwd}`))
    if (/^claudesquad_/.test(s.name)) text.append(node('small', 'Claude Squad 留下的实例（Catmux 已不再集成 cs）：可加入列表查看或用“结束会话”结束；若 cs 仍在运行，两边会互相改窗口大小。', 'squad-note'))
    const exists = [...sessions.values()].some(x => x.host === host && x.tmux === s.name)
    if (exists) { button.disabled = true; button.textContent = '已在列表' }
    button.onclick = () => action(async () => { const record = await hub.import({ host, tmux: s.name }); await reload(); $('info-dialog').close(); await select(record.id) })
    row.append(text,button); $('info-content').append(row)
  }
}
function showUpload(id, result, file) {
  if (!result) return
  const host = sessions.get(id)?.host || ''
  upload = { id, host, ...result }
  $('upload-host').textContent = host + ':'; $('upload-path').textContent = result.path; $('upload-path').title = `${host}:${result.path}`
  $('upload-thumb').hidden = true
  // Local thumbnail only (data: URL, CSP-safe); the remote copy is the verified one.
  if (file?.type?.startsWith('image/') && file.size <= 8 * 1024 * 1024) {
    const reader = new FileReader(); reader.onload = () => { if (upload?.path === result.path) { $('upload-thumb').src = reader.result; $('upload-thumb').hidden = false } }; reader.readAsDataURL(file)
  }
  $('upload-result').hidden = false
  toast(`已上传到 ${host}，${result.size} 字节，远端 SHA-256 已匹配。尚未发送给 AI。`)
  if (autoInsert() && id === active) action(() => insertPath(result.path))
}
const autoInsert = () => { try { return localStorage.getItem('upload-auto-insert') === '1' } catch { return false } }
async function uploadBlob(file) {
  const id = active; if (!id) { toast('请先选择一个远端会话'); return }
  if (/^(\.env.*|\.npmrc|\.netrc|id_(rsa|ed25519|ecdsa|dsa)(\..*)?|auth\.json|credentials.*|secrets.*|settings\.json|config\.toml)$/i.test(file.name) || /\.(pem|key|env)$/i.test(file.name)) throw new Error('不允许读取或上传私钥 / 登录凭据，请选择截图或项目文件')
  if (!file.size || file.size > 32 * 1024 * 1024) throw new Error('文件需小于 32 MiB')
  const bytes = new Uint8Array(await file.arrayBuffer())
  toast('正在通过 SSH 上传并校验文件…')
  showUpload(id, await hub.upload(id,bytes,file.name || 'screenshot.png'), file)
}
// ---- paste: images/files upload; text paths are checked against the SSH host ----
function pasteText(id, text) { terminals.get(id)?.term.paste(text) }
function pastedPath(text) {
  let p = text.trim()
  if (!p || p.length > 1024 || /[\r\n]/.test(p)) return null
  if (/^'.*'$|^".*"$/.test(p)) p = p.slice(1, -1)
  p = p.replace(/\\ /g, ' ')
  return /^(\/|~\/)/.test(p) && /\.[A-Za-z0-9]{1,8}$/.test(p) ? p : null
}
async function guardedPaste(id, text) {
  const file = pastedPath(text)
  if (!file) return pasteText(id, text)
  let r
  try { r = await hub.checkPath(id, file) } catch { return pasteText(id, text) }
  if (r.remote.exists || !r.local.exists) return pasteText(id, text)
  // The path exists only on this Mac: the remote CLI could never open it.
  const keep = { label: '仍然粘贴原文', action: () => pasteText(id, text) }
  if (r.local.image && r.local.file) toast(`这是本机路径，${r.host} 上不存在，远端无法读取。`, [
    { label: `上传到 ${r.host} 并插入远端路径`, action: async () => { toast(`正在通过 SSH 上传到 ${r.host}…`); const result = await hub.uploadLocal(id, file); showUpload(id, result); if (!autoInsert()) await insertPath(result.path) } }, keep])
  else toast(`这是本机路径，${r.host} 上不存在，远端程序无法读取它。`, [keep])
}
async function pasteClipboard(imagesOnly) {
  const id = active; if (!id) throw new Error('请先选择会话')
  let items = []
  try { items = await navigator.clipboard.read() } catch { if (imagesOnly) throw new Error('浏览器未允许读取剪贴板；可直接在终端按 ⌘V 粘贴图片') }
  for (const item of items) {
    const type = item.types.find(t => t.startsWith('image/'))
    if (type) { const blob = await item.getType(type); return uploadBlob(new File([blob], 'clipboard.' + (type.split('/')[1] || 'png').replace('jpeg', 'jpg'), { type })) }
  }
  if (imagesOnly) throw new Error('剪贴板里没有图片')
  const text = await navigator.clipboard.readText()
  if (text) await guardedPaste(id, text)
}
$('new-session').onclick = showCreate; $('welcome-create').onclick = showCreate
$('terminal-font-smaller').onclick = () => setTerminalFontSize(terminalFontSize - 1)
$('terminal-font-larger').onclick = () => setTerminalFontSize(terminalFontSize + 1)
$('terminal-font-reset').onclick = () => setTerminalFontSize(14)
$('terminal-focus').onclick = toggleTerminalFocus
updateFontControls()
// System fonts can finish resolving after a terminal opens. Re-fit on readiness
// without disconnecting/recreating a PTY or sending input to the remote CLI.
document.fonts?.ready.then(() => {
  for (const {term} of terminals.values()) term.refresh(0, term.rows - 1)
  requestAnimationFrame(fitActive)
})
$('create-form').onsubmit = create; $('create-cancel').onclick = () => $('create-dialog').close()
$('create-tool').onchange = () => { updateMode(); fillLaunch(true) }
$('create-preset').onchange = updateLaunchPreview; $('create-args').oninput = updateLaunchPreview
$('launch-reset').onclick = () => action(async () => { launchConfig = await hub.resetLaunchDefault($('create-tool').value); fillLaunch(true); toast('已恢复该工具的内置默认启动方式') })
$('create-project').addEventListener('change', scheduleBranches); $('create-project').addEventListener('input', scheduleBranches)
$('create-worktree').addEventListener('change', () => { delete $('create-worktree').dataset.auto; scheduleBranches(); updateWorktreeHint() })
$('create-base').onchange = () => { $('create-base').dataset.touched = '1'; updateBranchHint() }
$('create-target').oninput = () => { $('create-target').dataset.touched = '1'; updateBranchHint() }
$('create-host').onchange = () => { updateTransport(); scheduleBranches(); $('create-project').value = localStorage.getItem('last-project:' + $('create-host').value) || ($('create-host').value === info?.initialHost ? info.initialProject : '') ; projectInput.prefetch(); projectInput.refresh() }
$('filter').oninput = renderList
$('refresh-hosts').onclick = () => action(refreshHosts)
$('probe').onclick = () => action(showProbe); $('discover').onclick = () => action(discover)
$('info-close').onclick = () => $('info-dialog').close()
$('connect').onclick = () => action(async () => {
  if (canRevive(selected())) return reviveSession(active)
  try { await hub.connect(active) } finally { await reload() }
  fitActive(); terminals.get(active)?.term.focus()
  if (selected()?.recoveryNote) toast(selected().recoveryNote)
})
// Shown once a connect found the tmux session gone (e.g. the device rebooted).
const revivable = s => !!(s && s.mode === 'direct' && s.tmux && (!s.owned || s.tmux === `aihub-${s.id}`) && s.cwd && !['stopped', 'failed', 'creating'].includes(s.status))
const canRevive = s => revivable(s) && states.get(s.id) === 'missing'
async function reviveSession(id) {
  const s = sessions.get(id)
  const r = await hub.revive(id); await reload()
  fitActive(); terminals.get(id)?.term.focus()
  toast((r.resumed ? `已重建 tmux，${s.tool === 'codex' ? 'Codex' : 'Claude'} 正在接上原对话` : '已在原目录重建 tmux 会话') + (s.owned || s.tool === 'shell' ? '' : '（导入的会话：按 CLI 默认权限启动）'))
}
$('disconnect').onclick = () => action(() => hub.disconnect(active))
async function stopSession(id) { const r = await hub.stop(id); await reload(); return r }
// Catmux worktree tasks end through a dialog (stop only / clean up / push + PR).
const isTask = s => !!(s && s.owned && s.worktree && s.mode === 'direct' && s.tmux === `aihub-${s.id}`)
function endTask(s) { AIHubEndTask.open(s, { hub, toast, stopSession, reload, copyText }) }
$('stop').onclick = () => action(() => isTask(selected()) ? endTask(selected()) : stopSession(active))
async function forgetSession(id) {
  if (workbench.dirtyCount() && !window.confirm('右侧有未保存的编辑。仍然移除此会话记录？')) return
  if (!(await hub.forget(id))) return
  terminals.get(id)?.term.dispose(); terminals.get(id)?.el.remove(); terminals.delete(id); states.delete(id)
  workbench.forget(id)
  if (active === id) { active = null; localStorage.removeItem('active-session'); $('welcome').hidden = false; $('terminal-deck').hidden = true; workbench.setSession(null) }
  await reload()
}
$('forget').onclick = () => action(() => forgetSession(active))
$('attach').onclick = () => action(async () => { const id = active; toast('选择文件后通过 SSH 上传…'); showUpload(id,await hub.pickUpload(id)) })
$('copy-upload').onclick = () => action(() => hub.copy(upload.path))
$('insert-upload').onclick = () => action(async () => {
  if (!upload || upload.id !== active) throw new Error('请选择这个附件所属的会话')
  // Only a literal remote path. No Enter, no model request, no @ for tools that do not support it.
  await insertPath(upload.path)
})
// Only a literal path. No Enter, no model request, no tool-specific flags.
async function insertPath(file) {
  const s = selected(); if (!s) throw new Error('请先选择会话')
  const quoted = /^[A-Za-z0-9_@%+=:,./-]+$/.test(file) ? file : `'${file.replace(/'/g, `'\\''`)}'`
  await hub.write(s.id, s.tool === 'claude' ? `@${quoted} ` : `${quoted} `)
  terminals.get(s.id)?.term.focus(); toast(`已插入 ${s.host} 上的路径，没有按回车或发送提示`)
}
$('dismiss-upload').onclick = () => { $('upload-result').hidden = true }
document.addEventListener('paste', event => {
  // Only the terminal is special. Inputs, dialogs and the right-hand editor
  // keep ordinary paste behaviour.
  if (!active || $('create-dialog').open || $('info-dialog').open) return
  const target = event.target
  if (!target.closest?.('#terminal-deck') && target !== document.body) return
  const files = [...(event.clipboardData?.files || [])]
  if (files.length) {
    event.preventDefault(); event.stopImmediatePropagation()
    for (const file of files) action(() => uploadBlob(file))
    return
  }
  const text = event.clipboardData?.getData('text/plain') || ''
  if (!pastedPath(text)) return
  event.preventDefault(); event.stopImmediatePropagation()
  action(() => guardedPaste(active, text))
}, true)
$('terminal-deck').addEventListener('contextmenu', e => {
  const t = terminals.get(active), s = selected(); if (!t || !s) return
  const selection = t.term.getSelection()
  AIHubMenu.open(e, [
    { label: '复制', hint: '⌘C', disabled: !selection, action: () => copyText(selection, '选中文本') },
    { label: '粘贴', hint: '⌘V', action: () => pasteClipboard(false) },
    { label: `粘贴图片（上传到 ${s.host}）`, action: () => pasteClipboard(true) },
    { label: '全选', action: () => t.term.selectAll() },
    '-',
    { label: '复制最近输出（纯文本）', disabled: !s.tmux, action: () => copyRecentOutput(s) },
    { label: '在右侧查看终端历史', disabled: !s.tmux, action: () => showHistory(s) },
    { label: '滚动查看历史（tmux 复制模式）', hint: 'q 退出', disabled: !s.tmux, action: async () => { await hub.copyMode(s.id, true); t.term.focus(); toast('已进入 tmux 复制模式：滚轮 / PgUp 翻页，拖动选择即复制到本机，q 退出') } },
    '-',
    { label: `上传文件到 ${s.host}…`, action: () => $('attach').click() },
    { label: autoInsert() ? '✓ 上传后自动插入远端路径' : '上传后自动插入远端路径', action: () => { try { localStorage.setItem('upload-auto-insert', autoInsert() ? '0' : '1') } catch {}; toast(autoInsert() ? '已开启：上传完成后自动插入远端路径（不回车）' : '已关闭自动插入') } },
    { label: '清除本机滚动缓冲', hint: '不影响远端', action: () => t.term.clear() },
    '-',
    { label: '放大字号', hint: 'A＋', disabled: terminalFontSize >= 24, action: () => setTerminalFontSize(terminalFontSize + 1) },
    { label: '缩小字号', hint: 'A−', disabled: terminalFontSize <= 11, action: () => setTerminalFontSize(terminalFontSize - 1) },
    { label: $('terminal-focus').getAttribute('aria-pressed') === 'true' ? '退出专注' : '专注（收起两侧）', action: toggleTerminalFocus }
  ])
})
document.addEventListener('dragover', e => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault() })
document.addEventListener('drop', e => { if (!e.dataTransfer?.files.length || !active) return; e.preventDefault(); for (const file of e.dataTransfer.files) action(() => uploadBlob(file)) })
document.addEventListener('keydown', e => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'n') { e.preventDefault(); if (!$('create-dialog').open) showCreate() } })
new ResizeObserver(fitActive).observe($('workspace'))
workbench.init({ hub, toast, getSession: selected, insertText: file => action(() => insertPath(file)), onLayout: fitActive,
  onTerminal: s => action(() => openSideTerminal(s)), offTerminal: closeSideTerminal })
hub.onEvent(evt => {
  if (evt.type === 'backend') {
    if (!evt.online) $('backend-status').textContent = '本机后端断开，正在重连；远端 agent 保留'
    else if (initialized) $('backend-status').textContent = `本机后端已连接 · ${hosts.length} 个 SSH 别名`
  }
  // Output is broadcast for every connected session; render only terminals this
  // page has opened (selecting one later restores its tail from the snapshot).
  if (evt.type === 'update') toast('Catmux 已更新到新版本。刷新窗口以加载新界面（未保存的编辑草稿会保留）。', [{ label: '立即刷新', action: () => location.reload() }])
  if (evt.type === 'data') { const t = terminals.get(evt.id); if (t) feed(t, evt.data); noteOutput(evt.id, evt.data) }
  if (evt.type === 'state') { states.set(evt.id,evt.status); scheduleList(); workbench.onState(evt.id, evt.status); if (evt.id === sideTerm) updateSideBar(); if (evt.id === active) { updateToolbar(); $('status-detail').textContent = evt.detail || statusNames[evt.status]; fitActive() } }
})
// First paint from the local cache (names / paths only) so a reload does not
// flash an empty sidebar and the welcome screen before the backend answers.
function paintFromCache() {
  try {
    const cached = JSON.parse(localStorage.getItem('sessions-cache') || '[]'), last = localStorage.getItem('active-session')
    for (const s of cached) if (s && /^[a-f0-9]{32}$/.test(s.id)) sessions.set(s.id, s)
    if (last && sessions.has(last)) { active = last; $('welcome').hidden = true }
    renderList(); updateToolbar()
  } catch {}
}
function cacheSessions() {
  try { localStorage.setItem('sessions-cache', JSON.stringify([...sessions.values()].map(({ id, name, host, tool, cwd, project, group, owned, mode, status, launch, createdAt, tmux, companionOf }) => ({ id, name, host, tool, cwd, project, group, owned, mode, status, launch, createdAt, tmux, companionOf })))) } catch {}
}
async function init() {
  if (window.AIHubSingle && !(await AIHubSingle.claim())) { AIHubSingle.duplicate(); return }
  if (!hub) throw new Error('未连接后端。请运行 catmux start 后打开 http://127.0.0.1:48731。')
  paintFromCache()
  info = await hub.info(); await refreshHosts()
  launchConfig = await hub.launchSettings?.().catch(() => null)
  await reload()
  initialized = true
  const last = localStorage.getItem('active-session')
  if (last && sessions.has(last)) await select(last)
  if (active && !sessions.has(active)) { active = null; $('welcome').hidden = false; updateToolbar() }
  if (!active) $('welcome').hidden = false
  document.body.classList.remove('booting'); updateToolbar()
  if (!info.tssh) toast('本机未安装 tssh，可使用普通 SSH；UDP 漫游需安装 tssh')
  document.body.dataset.ready = 'true'
}
async function refreshHosts() {
  const preferred = $('host').value || localStorage.getItem('last-host') || info?.initialHost
  hosts = await hub.hosts()
  fillHosts($('host'), preferred); fillHosts($('create-host'), preferred)
  $('host').disabled = !hosts.length
  for (const id of ['new-session','welcome-create','probe','discover']) $(id).disabled = !hosts.length
  $('backend-status').textContent = hosts.length ? `本机后端已连接 · ${hosts.filter(h => !h.local).length} 台远程设备` : 'SSH 配置中没有可用主机；创建已禁用'
  if (!initialized && info) initialized = true
}
// Device settings live on the local backend, never in browser localStorage.
let deviceSettings = null, deviceSelected = null, deviceWorking = false, deviceDirty = false, bootstrapScript = null, bootstrapImported = null, devicePlatform = ''
function deviceResult(message, state = '') { $('device-result').textContent = message; $('device-result').className = `device-result ${state}` }
function currentDeviceGuide() {
  return CatmuxDeviceGuide.build({ alias: $('device-alias').value, hostname: $('device-hostname').value, user: $('device-user').value, port: $('device-port').value,
    identity: $('device-auth').value === 'key' ? $('device-identity').value.trim() : '', defaultKey: deviceSettings?.keys?.[0]?.path,
    saved: !!deviceSelected && !deviceDirty, transport: $('device-transport').value })
}
function renderDeviceGuide() {
  const guide = currentDeviceGuide(), box = $('device-guide-steps'); box.replaceChildren()
  const step = ({ title, note, command }) => {
    const section = node('section', null, 'device-guide-step'); section.append(node('h3', title), node('p', note))
    if (command) {
      const panel = node('div', null, 'device-guide-command'), copy = node('button', '复制命令'); copy.type = 'button'
      copy.onclick = () => action(async () => { await hub.copy(command); toast('命令已复制，请在本机 Mac 的终端中执行') })
      panel.append(node('pre', command), copy); section.append(panel)
    } else section.append(node('p', '先填写有效的主机地址、用户名和端口，命令会自动生成。'))
    return section
  }
  for (const s of guide.steps) box.append(step(s))
  const fallback = node('details'), summary = node('summary', '没有 ssh-copy-id？展开备用命令')
  fallback.append(summary, step({ title: '本机 Mac：备用公钥安装', note: '只传输 .pub 公钥并追加到远端 authorized_keys，不覆盖已有公钥。可能需要服务器密码；没有服务器登录权限时，将公钥交给管理员安装。', command: guide.fallback }))
  box.append(fallback)
}
function fillDevice(p = null) {
  devicePlatform = p?.platform || ''
  if (!(bootstrapImported && p?.identity === bootstrapImported.identity && p?.user === bootstrapImported.user && bootstrapImported.addresses.includes(p?.hostname))) {
    bootstrapImported = null; $('device-bootstrap-imported').hidden = true; $('device-bootstrap-confirm').checked = false
  }
  deviceSelected = p?.alias || null
  deviceDirty = false
  for (const [field, value] of Object.entries({ alias: p?.alias || '', hostname: p?.hostname || '', user: p?.user || '', port: p?.port || 22, identity: p?.identity || '', transport: p?.transport || 'ssh' })) $('device-' + field).value = value
  $('device-alias').readOnly = !!p
  $('device-auth').value = p?.identity ? 'key' : 'agent'; $('device-key-label').hidden = !p?.identity
  $('device-command').value = ''; $('device-test').disabled = !p
  deviceResult(p ? '编辑后保存再测试。别名不可改，已有任务会继续使用该设备。' : '填写配置并保存，设备会立即出现在下拉框。首次连接需要先核对主机指纹。')
  renderDevices()
  renderDeviceGuide()
}
function renderDevices() {
  const list = $('device-list'); list.replaceChildren()
  for (const h of hosts.filter(h => !h.local)) {
    const p = deviceSettings.profiles.find(p => p.alias === h.alias)
    const button = node('button', h.alias, 'device-entry'); button.type = 'button'; button.setAttribute('aria-pressed', String(deviceSelected === h.alias))
    button.append(node('small', `${h.user || ''}@${h.hostname || ''} · ${p ? '页面管理' : 'SSH config'}`))
    button.onclick = () => {
      if (deviceWorking) return
      if (p) fillDevice(p)
      else { fillDevice(); deviceResult(`“${h.alias}”来自已有 SSH config。为保护原配置，页面不编辑它；可以添加另一个别名。`) }
    }
    list.append(button)
  }
  if (!list.children.length) list.append(node('p', '尚未添加远程设备', 'muted'))
}
async function openDevices() {
  deviceSettings = await hub.deviceSettings(); await refreshHosts()
  $('device-storage').textContent = `保存到 ${deviceSettings.file}，并在 ${deviceSettings.config} 顶部加入 Include。现有配置保持不变；首次修改已有 config 前会备份。`
  $('device-keys').replaceChildren(...deviceSettings.keys.map(k => { const o = node('option', k.name); o.value = k.path; return o }))
  $('device-transport').querySelector('[value=udp]').disabled = !deviceSettings.tssh
  refreshBootstrapKeys()
  fillDevice(); $('devices-dialog').showModal(); $('device-bootstrap-os').focus(); $('devices-dialog').scrollTop = 0
}
$('manage-devices').onclick = () => action(openDevices)
$('devices-close').onclick = () => { if (!deviceWorking) $('devices-dialog').close() }
$('devices-dialog').addEventListener('cancel', e => { if (deviceWorking) e.preventDefault() })
$('device-new').onclick = () => { if (!deviceWorking) fillDevice() }
$('device-auth').onchange = () => { $('device-key-label').hidden = $('device-auth').value !== 'key'; renderDeviceGuide() }
$('device-form').addEventListener('input', e => { if (e.target.id.startsWith('device-bootstrap-')) return; deviceDirty = true; $('device-test').disabled = true; if (e.target.id !== 'device-command') renderDeviceGuide() })
function refreshBootstrapKeys(preferred) {
  const select = $('device-bootstrap-key'), previous = preferred || select.value
  select.replaceChildren(...deviceSettings.keys.map(k => { const o = node('option', k.name); o.value = k.path; return o }))
  if (!select.children.length) { const o = node('option', '没有密钥，请先新建或用终端生成'); o.value = ''; select.append(o) }
  if ([...select.options].some(o => o.value === previous)) select.value = previous
}
function bootstrapStatus(message, state = '') { $('device-bootstrap-status').textContent = message; $('device-bootstrap-status').className = `device-result ${state}` }
async function bootstrapOperation(fn) {
  if (deviceWorking) return
  await deviceOperation(async () => { try { await fn() } catch (e) { bootstrapStatus(e.message, 'error') } })
}
$('device-bootstrap-create-key').onclick = () => bootstrapOperation(async () => {
  if (!window.confirm('生成 ~/.ssh/id_ed25519_catmux 专用密钥？它没有口令，私钥只保留本机 0600 文件。已有文件不会覆盖；需要口令保护请取消后在终端生成。')) return
  bootstrapStatus('正在本机生成专用密钥…')
  const r = await hub.createDeviceKey(true); deviceSettings = await hub.deviceSettings(); refreshBootstrapKeys(r.identity)
  bootstrapStatus('专用密钥已生成并选中。下一步选择远端系统，生成脚本。', 'ok')
})
$('device-bootstrap-download').onclick = () => bootstrapOperation(async () => {
  const identity = $('device-bootstrap-key').value
  if (!identity) throw new Error('请先选择本机密钥，或点击“新建专用密钥”')
  bootstrapStatus('正在读取所选 .pub 公钥并生成脚本（不读取私钥）…')
  bootstrapScript = await hub.deviceSetupScript({ platform: $('device-bootstrap-os').value, identity })
  const r = bootstrapScript, url = URL.createObjectURL(new Blob([r.script], { type: 'text/plain;charset=utf-8' })), link = node('a')
  link.href = url; link.download = r.filename; document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000)
  $('device-bootstrap-generated').hidden = false
  $('device-bootstrap-preview').textContent = r.script
  $('device-bootstrap-run').textContent = r.platform === 'windows' ? `Unblock-File -LiteralPath .\\${r.filename}\n& .\\${r.filename}` : `bash ./${r.filename}`
  $('device-bootstrap-instruction').textContent = `② 将 ${r.filename} 传到新设备，在文件所在目录执行下面的命令。${r.platform === 'windows' ? '使用目标 Windows 设备的管理员 PowerShell；执行前检查脚本。若策略阻止运行，请按组织策略处理，不要绕过。仅配置 SSH，任务需 WSL。' : '在远端以要登录的用户运行，不要 sudo bash；脚本会在需要安装或开启服务时单独请求确认。'} 授权公钥指纹：${r.fingerprint}`
  bootstrapStatus('脚本已下载。执行后将完整结果块粘贴到步骤③。脚本配对信息有效24小时，重启后端后需重新生成。', 'ok')
})
$('device-bootstrap-copy-run').onclick = () => action(async () => { await hub.copy($('device-bootstrap-run').textContent); toast('已复制，请在目标设备的终端执行，不是在本机 Catmux 终端中执行') })
$('device-bootstrap-import').onclick = () => bootstrapOperation(async () => {
  const imported = await hub.importDeviceSetup($('device-bootstrap-result').value)
  if (deviceSelected) throw new Error('请先点击“添加主机”，不要用新设备结果覆盖已有设备')
  bootstrapImported = imported; devicePlatform = imported.platform
  $('device-bootstrap-address').replaceChildren(...imported.addresses.map(address => { const o = node('option', address); o.value = address; return o }))
  $('device-hostname').value = imported.addresses[0]; $('device-user').value = imported.user; $('device-port').value = imported.port
  $('device-auth').value = 'key'; $('device-identity').value = imported.identity; $('device-key-label').hidden = false; $('device-transport').value = 'ssh'
  if (!$('device-alias').value) $('device-alias').value = `${imported.platform}-${imported.addresses[0].replace(/[^A-Za-z0-9_.-]/g, '-')}`.slice(0,100)
  $('device-bootstrap-confirm').checked = false; $('device-bootstrap-imported').hidden = false
  $('device-bootstrap-fingerprints').textContent = `目标设备主机指纹（不是本机公钥指纹）：\n${imported.fingerprints.join('\n')}\n保存后首次连接时，只有 SSH 提示的指纹与此处某一项相同，才输入 yes。`
  deviceDirty = true; $('device-test').disabled = true; renderDeviceGuide(); bootstrapStatus(imported.note, 'ok')
})
$('device-bootstrap-address').onchange = () => { $('device-hostname').value = $('device-bootstrap-address').value; deviceDirty = true; $('device-test').disabled = true; renderDeviceGuide() }
$('device-guide-use').onclick = () => {
  $('device-identity').value = currentDeviceGuide().key; $('device-auth').value = 'key'; $('device-key-label').hidden = false
  deviceDirty = true; $('device-test').disabled = true; renderDeviceGuide(); deviceResult('已选择引导中的私钥。请先在终端完成准备命令，再点击保存。')
}
$('device-parse').onclick = () => {
  try {
    const argv = splitArgs($('device-command').value.trim())
    if (argv.shift() !== 'ssh') throw new Error('请输入 ssh 用户@主机 [-p 端口] [-i 私钥路径]，不会执行命令')
    let destination = '', port = '22', identity = ''
    while (argv.length) {
      const a = argv.shift()
      if (a === '-p' || a === '-i') { const v = argv.shift(); if (!v) throw new Error('SSH 参数缺少值'); if (a === '-p') port = v; else identity = v }
      else if (!destination && !a.startsWith('-')) destination = a
      else throw new Error('这里只支持 -p 和 -i；跳板机等高级选项请配置 SSH config')
    }
    const m = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)@(?:\[([0-9a-fA-F:]+)\]|([A-Za-z0-9][A-Za-z0-9.:%_-]*))$/.exec(destination)
    if (!m || !/^\d+$/.test(port) || +port < 1 || +port > 65535) throw new Error('命令格式无效，例如 ssh ubuntu@192.168.1.10 -p 22')
    $('device-user').value = m[1]; $('device-hostname').value = m[2] || m[3]; $('device-port').value = port
    $('device-identity').value = identity; $('device-auth').value = identity ? 'key' : 'agent'; $('device-key-label').hidden = !identity
    if (!$('device-alias').value) $('device-alias').value = (m[2] || m[3]).replace(/[:%]/g, '-')
    deviceDirty = true; $('device-test').disabled = true; renderDeviceGuide(); deviceResult('已填入连接信息，请检查后保存。'); $('device-alias').focus()
  } catch (e) { deviceResult(e.message, 'error') }
}
async function deviceOperation(fn) {
  if (deviceWorking) return
  deviceWorking = true
  const controls = [...$('device-form').querySelectorAll('input,select,button'), $('device-new'), $('devices-close')]
  const disabled = controls.map(c => c.disabled); controls.forEach(c => { c.disabled = true })
  try { await fn() } catch (e) { deviceResult(e.message, 'error') }
  finally { controls.forEach((c, i) => { c.disabled = disabled[i] }); deviceWorking = false; $('device-test').disabled = !deviceSelected || deviceDirty }
}
$('device-form').onsubmit = e => {
  e.preventDefault()
  deviceOperation(async () => {
    const opts = Object.fromEntries(['alias','hostname','user','port','transport'].map(k => [k, $('device-' + k).value]))
    if (bootstrapImported && !$('device-bootstrap-confirm').checked) throw new Error('请先确认结果中的主机指纹来源，再保存。首次 SSH 登录仍需核对指纹。')
    if (devicePlatform) opts.platform = devicePlatform
    opts.identity = $('device-auth').value === 'key' ? $('device-identity').value.trim() : ''
    if ($('device-auth').value === 'key' && !opts.identity) throw new Error('请输入已有私钥文件路径')
    if (deviceSelected) opts.originalAlias = deviceSelected
    deviceResult('正在保存 SSH 配置…')
    const p = await hub.saveDevice(opts)
    deviceSettings = await hub.deviceSettings(); await refreshHosts(); $('host').value = p.alias; $('create-host').value = p.alias
    delete $('create-transport').dataset.host; updateTransport(); fillDevice(p)
    deviceResult(`已保存 ${p.alias}，设备下拉框已更新。可测试 SSH 连接；未知主机需先在终端运行 ssh ${p.alias} 并核对指纹。`, 'ok')
  })
}
$('device-test').onclick = () => deviceOperation(async () => {
  deviceResult('正在测试 SSH 认证与远端工具（不创建任务）…')
  const r = await hub.testDevice(deviceSelected); deviceResult(`${r.note}\n${r.output}`, 'ok')
})
init().catch(e => { document.body.classList.remove('booting'); updateToolbar(); $('welcome').hidden = !!active; toast(`启动检查失败：${e.message}`); $('backend-status').textContent = e.message; document.body.dataset.ready = 'error' })
