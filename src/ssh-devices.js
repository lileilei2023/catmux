'use strict'
const fs = require('fs')
const path = require('path')
const os = require('os')

function safe(value, label, re, fallback = '') {
  value = String(value ?? fallback).trim()
  if (!re.test(value)) throw new Error(`${label}格式无效`)
  return value
}
function profile(input) {
  const alias = safe(input.alias, '设备别名', /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/)
  if (alias === 'local') throw new Error('local 是本机保留名称')
  const hostname = safe(input.hostname, '主机地址', /^(?:[A-Za-z0-9][A-Za-z0-9.:%_-]{0,252}|[0-9a-fA-F:]{2,45})$/)
  const user = safe(input.user, '用户名', /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/)
  const port = Number(input.port || 22)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口需为 1–65535')
  const transport = input.transport || 'ssh'
  if (!['ssh', 'udp'].includes(transport)) throw new Error('连接方式无效')
  const identity = String(input.identity || '').trim()
  if (identity && (!/^(\/|~\/)/.test(identity) || /[\r\n\0"\\]/.test(identity) || identity.endsWith('.pub'))) throw new Error('请选择私钥文件路径，不是 .pub 公钥；不要粘贴密钥内容')
  const platform = input.platform || ''
  if (platform && !['linux','macos','windows'].includes(platform)) throw new Error('设备系统无效')
  return { alias, hostname, user, port, transport, identity, ...(platform ? { platform } : {}) }
}
function read(file) {
  if (!fs.existsSync(file)) return ''
  const st = fs.lstatSync(file)
  if (!st.isFile() || st.isSymbolicLink() || st.size > 1024 * 1024 || (process.getuid && st.uid !== process.getuid())) throw new Error('SSH 配置文件归属或类型无效')
  return fs.readFileSync(file, 'utf8')
}
function atomic(file, content) {
  const tmp = `${file}.${require('crypto').randomUUID()}.tmp`
  try { fs.writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, file) }
  finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) }
}
// Discover literal aliases only. OpenSSH itself resolves their effective options
// via ssh -G; we never evaluate shell commands from a pasted connection string.
function aliases(file, visited = new Set(), rootDir = path.dirname(file)) {
  if (visited.size >= 64 || visited.has(file)) return []
  visited.add(file)
  const found = []
  for (const line of read(file).split(/\r?\n/)) {
    const m = /^\s*(Host|Include)\s+(.+?)\s*(?:#.*)?$/i.exec(line)
    if (!m) continue
    const values = m[2].match(/"[^"]*"|'[^']*'|\S+/g) || []
    for (let v of values) {
      v = v.replace(/^["']|["']$/g, '')
      if (m[1].toLowerCase() === 'host') { if (/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(v) && v !== 'local') found.push(v) }
      else {
        const target = v.startsWith('~/') ? path.join(rootDir, '..', v.slice(2)) : path.resolve(rootDir, v)
        if (!/[?*]/.test(target)) found.push(...aliases(target, visited, rootDir))
        else {
          const dir = path.dirname(target), pattern = path.basename(target)
          if (!/[?*]/.test(dir) && fs.existsSync(dir)) {
            const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$')
            for (const name of fs.readdirSync(dir).filter(n => re.test(n))) found.push(...aliases(path.join(dir, name), visited, rootDir))
          }
        }
      }
    }
  }
  return [...new Set(found)]
}
class SSHDevices {
  constructor({ home = os.homedir(), run, ssh, tssh } = {}) {
    this.home = home; this.dir = path.join(home, '.ssh'); this.config = path.join(this.dir, 'config')
    this.file = path.join(this.dir, 'catmux_hosts'); this.run = run; this.ssh = ssh; this.tssh = tssh
  }
  profiles() {
    const content = read(this.file)
    if (!content) return []
    if (!content.startsWith('# Catmux managed SSH hosts\n')) throw new Error('catmux_hosts 不是 Catmux 管理的文件，未修改')
    return content.split('\n').filter(l => l.startsWith('# profile ')).map(l => profile(JSON.parse(l.slice(10))))
  }
  async hosts() {
    const managed = new Map(this.profiles().map(p => [p.alias, p]))
    let items = []
    if (this.tssh) {
      const r = await this.run(this.tssh, ['--list-hosts'])
      if (!r.code) items = JSON.parse(r.out).map(h => ({ alias: h.Alias, hostname: h.Host, user: h.User, port: h.Port || '22' }))
    }
    if (!items.length && this.ssh) {
      for (const alias of aliases(this.config)) {
        const r = await this.run(this.ssh, ['-G', '-F', this.config, '-o', 'CanonicalizeHostname=no', alias])
        if (r.code) continue
        const options = Object.fromEntries(r.out.split('\n').map(l => { const i = l.indexOf(' '); return [l.slice(0, i), l.slice(i + 1)] }))
        items.push({ alias, hostname: options.hostname, user: options.user, port: options.port || '22' })
      }
    }
    return items.filter(h => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(h.alias) && h.alias !== 'local')
      .map(h => ({ ...h, managed: managed.has(h.alias), transport: managed.get(h.alias)?.transport || 'ssh', platform: managed.get(h.alias)?.platform || '' }))
  }
  keys() {
    if (!fs.existsSync(this.dir)) return []
    return fs.readdirSync(this.dir).filter(n => /^id_[A-Za-z0-9_.-]+$/.test(n) && !n.endsWith('.pub'))
      .filter(n => fs.lstatSync(path.join(this.dir, n)).isFile()).map(n => ({ name: n, path: path.join(this.dir, n) }))
  }
  async settings() { return { profiles: this.profiles(), keys: this.keys(), config: this.config, file: this.file, tssh: !!this.tssh } }
  async createKey({ confirmed } = {}) {
    if (confirmed !== true) throw new Error('请先确认生成无口令的专用密钥；私钥只保留在本机')
    if (this.creatingKey) throw new Error('正在生成密钥，请稍后再试')
    this.creatingKey = true
    let dir, linked = false
    const identity = path.join(this.dir, 'id_ed25519_catmux'), pub = identity + '.pub'
    try {
      fs.mkdirSync(this.dir, { mode: 0o700, recursive: true })
      const st = fs.lstatSync(this.dir)
      if (st.isSymbolicLink() || !st.isDirectory() || (process.getuid && st.uid !== process.getuid()) || (st.mode & 0o022)) throw new Error('.ssh 目录归属或权限不安全')
      if (fs.existsSync(identity) || fs.existsSync(pub)) throw new Error('专用密钥已存在，请选择已有密钥；不会覆盖')
      dir = fs.mkdtempSync(path.join(this.dir, '.catmux-key-')); fs.chmodSync(dir, 0o700)
      const r = await this.run('ssh-keygen', ['-t','ed25519','-f',path.join(dir,'key'),'-N','','-C','catmux'], null, 15000)
      if (r.code) throw new Error('密钥生成失败：' + r.err.slice(-300))
      // Hard links are exclusive: no race can overwrite an existing key.
      fs.linkSync(path.join(dir,'key'), identity); linked = true
      fs.linkSync(path.join(dir,'key.pub'), pub)
      return { identity }
    } catch (e) { if (linked) fs.unlinkSync(identity); throw e }
    finally {
      if (dir) { for (const name of ['key','key.pub']) { const f = path.join(dir,name); if (fs.existsSync(f)) fs.unlinkSync(f) }; fs.rmdirSync(dir) }
      this.creatingKey = false
    }
  }
  async setupScript({ platform, identity } = {}) {
    if (typeof identity !== 'string' || !/^(\/|~\/)/.test(identity) || /[\r\n\0]/.test(identity) || identity.endsWith('.pub')) throw new Error('请选择本机已有私钥对应的路径')
    const file = identity.startsWith('~/') ? path.join(this.home, identity.slice(2)) : identity
    if (!fs.statSync(file).isFile()) throw new Error('对应私钥文件不存在')
    const pub = read(file + '.pub') // Only read the explicitly selected PUBLIC file.
    const { publicKey, generate } = require('./device-bootstrap')
    const key = publicKey(pub)
    // OpenSSH validates the entire public-key structure, not just its prefix.
    const checked = await this.run('ssh-keygen', ['-l','-f',file + '.pub','-E','sha256'])
    if (checked.code) throw new Error('公钥文件无效，请重新选择')
    this.pairings ||= new Map()
    for (const [id, value] of this.pairings) if (Date.now() - value.at > 24 * 3600000) this.pairings.delete(id)
    if (this.pairings.size >= 256) throw new Error('生成脚本过多，请重启后端再试')
    const id = require('crypto').randomUUID(), result = generate(platform, key.text, id)
    this.pairings.set(id, { identity: file, platform, at: Date.now() })
    return { ...result, identity: file, platform }
  }
  importSetup({ result } = {}) {
    const parsed = require('./device-bootstrap').parseResult(result), pairing = this.pairings?.get(parsed.pairing)
    if (!pairing || Date.now() - pairing.at > 24 * 3600000 || pairing.platform !== parsed.platform) throw new Error('结果不属于本次生成的脚本，或后端已重启/超过24小时。请重新生成并执行脚本。')
    return { ...parsed, identity: pairing.identity, note: parsed.platform === 'windows' ? '原生 Windows 仅支持 SSH 认证配置，Catmux 任务请使用 WSL/Linux。' : '已导入候选连接信息，尚未保存或信任主机。选择可达地址并核对主机指纹后保存。' }
  }
  async save(input) {
    if (this.saving) throw new Error('正在保存设备，请稍后再试')
    this.saving = true
    try { return await this.saveProfile(input) } finally { this.saving = false }
  }
  async saveProfile(input) {
    const p = profile(input), current = this.profiles()
    if (current.some(h => h.alias === p.alias) && !input.originalAlias) throw new Error('别名已存在，请从左侧选择该设备后编辑')
    if (input.originalAlias && !current.some(h => h.alias === input.originalAlias)) throw new Error('要编辑的设备已不存在，请重新打开管理设备')
    if (input.originalAlias && input.originalAlias !== p.alias) throw new Error('编辑设备时不能更改别名，以免已有任务失去连接')
    if (!current.some(h => h.alias === p.alias) && (await this.hosts()).some(h => h.alias === p.alias)) throw new Error('别名已存在于 SSH config 中；请使用新别名，原配置不会被覆盖')
    if (p.transport === 'udp' && !this.tssh) throw new Error('请先安装 tssh，或选择 SSH TCP')
    if (p.identity) {
      const file = p.identity.startsWith('~/') ? path.join(this.home, p.identity.slice(2)) : p.identity
      if (!fs.statSync(file).isFile()) throw new Error('私钥路径不是文件')
    }
    fs.mkdirSync(this.dir, { mode: 0o700, recursive: true })
    const st = fs.lstatSync(this.dir)
    if (st.isSymbolicLink() || !st.isDirectory() || (process.getuid && st.uid !== process.getuid()) || (st.mode & 0o022)) throw new Error('.ssh 目录归属或权限不安全')
    const config = read(this.config), include = 'Include "~/.ssh/catmux_hosts"'
    const next = [...current.filter(h => h.alias !== p.alias), p]
    const text = '# Catmux managed SSH hosts\n' + next.map(h => `# profile ${JSON.stringify(h)}\nHost ${h.alias}\n  HostName ${h.hostname}\n  User ${h.user}\n  Port ${h.port}\n${h.identity ? `  IdentityFile "${h.identity}"\n  IdentitiesOnly yes\n` : ''}`).join('\n')
    if (config && !config.split(/\r?\n/).includes(include)) {
      const backup = `${this.config}.catmux-backup.${require('crypto').randomUUID()}`
      fs.copyFileSync(this.config, backup, fs.constants.COPYFILE_EXCL); fs.chmodSync(backup, 0o600)
    }
    atomic(this.file, text)
    if (!config.split(/\r?\n/).includes(include)) atomic(this.config, `${include}\n\n${config}`)
    return p
  }
  async test(alias) {
    const host = (await this.hosts()).find(h => h.alias === alias)
    if (!host) throw new Error('请先保存设备')
    const r = await this.run(this.ssh, ['-a', '-x', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'RemoteCommand=none', '-o', 'ConnectTimeout=8', '-T', alias,
      host.platform === 'windows' ? 'echo CATMUX_SSH_OK' : 'printf "CATMUX_SSH_OK\\n"; command -v tmux; command -v python3; command -v tsshd'], null, 15000)
    if (!r.out.includes('CATMUX_SSH_OK')) {
      if (/Host key verification|REMOTE HOST IDENTIFICATION/i.test(r.err)) throw new Error(`主机指纹尚未信任或发生变化。请在本机终端运行 ssh ${alias}，向管理员核对指纹；不要跳过校验。`)
      if (/Permission denied/i.test(r.err)) throw new Error('认证失败：确认远端已安装对应公钥；加密私钥请先用 ssh-add 加载到 SSH Agent。此版本不支持密码登录。')
      throw new Error((r.err.trim() || 'SSH 连接失败，请检查地址、端口和网络').slice(-1000))
    }
    return { connected: true, output: r.out.trim(), note: host.platform === 'windows' ? 'SSH 认证成功；原生 Windows 仅支持 SSH 配置，Catmux 任务请使用 WSL/Linux。' : 'SSH 认证成功。远端需要 tmux 与 python3；UDP 还需要 tsshd 和网络支持。' }
  }
}
module.exports = { SSHDevices, profile, aliases }
