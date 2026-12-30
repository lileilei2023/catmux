'use strict'
const test = require('node:test'), assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { SSHDevices, profile, aliases } = require('../src/ssh-devices')
const { spawnSync } = require('node:child_process')
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'catmux-devices-'))
  fs.mkdirSync(path.join(home, '.ssh'), { mode: 0o700 })
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const calls = []
  const run = async (file, args) => {
    calls.push({ file, args })
    return args[0] === '-G' ? { code: 0, out: 'hostname test.example\nuser ubuntu\nport 2222\n', err: '' }
      : { code: 0, out: 'CATMUX_SSH_OK\n/usr/bin/tmux\n/usr/bin/python3\n', err: '' }
  }
  return { home, calls, manager: new SSHDevices({ home, ssh: '/usr/bin/ssh', run }) }
}
const opts = { alias: 'dev', hostname: '10.0.0.2', user: 'ubuntu', port: 22, transport: 'ssh' }
test('device inputs reject config injection and reserved aliases', () => {
  for (const extra of [{ alias: 'local' }, { hostname: 'host\nProxyCommand evil' }, { user: '-oProxyCommand=evil' }, { identity: 'PRIVATE KEY' }, { identity: '/key\nHost *' }, { port: 65536 }, { transport: 'password' }]) assert.throws(() => profile({ ...opts, ...extra }))
})
test('save preserves existing config, creates private config and backs up once', async t => {
  const { manager } = fixture(t), original = 'Host old\n  HostName existing.example\n  User test\n'
  fs.writeFileSync(manager.config, original, { mode: 0o600 })
  await manager.save(opts)
  assert.equal(fs.readFileSync(manager.config, 'utf8'), 'Include "~/.ssh/catmux_hosts"\n\n' + original)
  assert.equal(fs.statSync(manager.file).mode & 0o777, 0o600)
  const backup = fs.readdirSync(manager.dir).find(n => n.startsWith('config.catmux-backup.'))
  assert.equal(fs.readFileSync(path.join(manager.dir, backup), 'utf8'), original)
  await manager.save({ ...opts, originalAlias: 'dev', port: 2222 })
  assert.equal(manager.profiles().length, 1); assert.equal(manager.profiles()[0].port, 2222)
  assert.equal(fs.readdirSync(manager.dir).filter(n => n.startsWith('config.catmux-backup.')).length, 1)
  await assert.rejects(manager.save(opts), /别名已存在/)
  await assert.rejects(manager.save({ ...opts, originalAlias: 'dev', alias: 'new' }), /不能更改/)
})
test('ordinary SSH aliases and Include patterns load without tssh', async t => {
  const { manager } = fixture(t)
  fs.mkdirSync(path.join(manager.dir, 'hosts'))
  fs.writeFileSync(path.join(manager.dir, 'hosts', 'dev.conf'), 'Host dev other * !hidden\n')
  fs.writeFileSync(manager.config, 'Include hosts/*.conf\nHost local\n')
  assert.deepEqual(aliases(manager.config), ['dev', 'other'])
  assert.equal((await manager.hosts()).length, 2)
})
test('real OpenSSH resolves host options without tssh', async t => {
  const { manager } = fixture(t)
  fs.writeFileSync(manager.config, 'Host dev\n HostName 192.0.2.10\n User ubuntu\n Port 2222\n')
  manager.run = async (file, args) => { const r = spawnSync(file, args, { encoding: 'utf8' }); return { code: r.status, out: r.stdout, err: r.stderr } }
  const hosts = await manager.hosts()
  assert.equal(hosts[0].hostname, '192.0.2.10'); assert.equal(hosts[0].port, '2222')
})
test('unmanaged aliases/files and symlink configs are never overwritten', async t => {
  const { manager } = fixture(t)
  fs.writeFileSync(manager.config, 'Host dev\n HostName example.com\n')
  await assert.rejects(manager.save(opts), /原配置不会被覆盖/)
  fs.writeFileSync(manager.file, 'user content')
  await assert.rejects(manager.save(opts), /不是 Catmux/)
  fs.unlinkSync(manager.file); fs.unlinkSync(manager.config)
  const other = path.join(manager.home, 'other'); fs.writeFileSync(other, 'unchanged'); fs.symlinkSync(other, manager.config)
  await assert.rejects(manager.save(opts), /归属或类型/)
  assert.equal(fs.readFileSync(other, 'utf8'), 'unchanged')
})
test('keys expose paths only; tests stay noninteractive and do not trust host keys', async t => {
  const { manager, calls } = fixture(t)
  fs.writeFileSync(path.join(manager.dir, 'id_ed25519'), 'DO NOT READ SECRET')
  fs.writeFileSync(path.join(manager.dir, 'id_ed25519.pub'), 'public')
  assert.deepEqual(manager.keys().map(k => k.name), ['id_ed25519'])
  manager.hosts = async () => [{ alias: 'dev' }]
  assert.equal((await manager.test('dev')).connected, true)
  const args = calls.at(-1).args
  assert(args.includes('BatchMode=yes')); assert(args.includes('StrictHostKeyChecking=yes')); assert(!args.some(a => /new-session|accept-new/.test(a)))
  manager.run = async () => ({ out: '', code: 255, err: 'Host key verification failed' })
  await assert.rejects(manager.test('dev'), /核对指纹/)
  manager.run = async () => ({ out: '', code: 255, err: 'Permission denied (publickey)' })
  await assert.rejects(manager.test('dev'), /不支持密码/)
})
