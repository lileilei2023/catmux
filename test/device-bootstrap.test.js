'use strict'
const test = require('node:test'), assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { SSHDevices } = require('../src/ssh-devices')
const { publicKey, generate, parseResult } = require('../src/device-bootstrap')
function testKey() {
  const type = Buffer.from('ssh-ed25519'), length = Buffer.alloc(4), keyLength = Buffer.alloc(4)
  length.writeUInt32BE(type.length); keyLength.writeUInt32BE(32)
  return 'ssh-ed25519 ' + Buffer.concat([length,type,keyLength,crypto.randomBytes(32)]).toString('base64') + ' fixture'
}
const pairing = '12345678-1234-4234-8234-123456789abc', key = testKey(), fp = publicKey(key).fingerprint
function block(platform = 'linux', id = pairing) { return `CATMUX_DEVICE_BEGIN\nversion=1\npairing=${id}\nplatform=${platform}\nuser=ubuntu\naddresses=192.0.2.10 10.0.0.2\nport=2222\nfingerprints=${fp}\nCATMUX_DEVICE_END\n` }
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'catmux-bootstrap-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const run = async (file, args) => {
    const r = spawnSync(file, args, { encoding: 'utf8', timeout: 15000 }); return { code: r.status, out: r.stdout, err: r.stderr }
  }
  return { home, manager: new SSHDevices({ home, run, ssh: '/usr/bin/ssh' }) }
}
test('three generated scripts contain only the public key and shell scripts parse', () => {
  for (const platform of ['macos','linux','windows']) {
    const r = generate(platform,key,pairing)
    assert(r.script.includes(publicKey(key).text)); assert(r.script.includes(pairing)); assert(!r.script.includes('@@'))
    assert(!r.script.includes('PRIVATE KEY')); assert(!r.script.includes('StrictHostKeyChecking=no'))
    if (platform !== 'windows') { const check = spawnSync('/bin/bash',['-n'],{input:r.script,encoding:'utf8'}); assert.equal(check.status,0,check.stderr) }
  }
  const ps = generate('windows',key,pairing).script
  assert(ps.includes('administrators_authorized_keys')); assert(ps.includes('Read-Host')); assert(ps.includes('SetAccessRuleProtection'))
  assert.throws(() => publicKey('-----BEGIN OPENSSH PRIVATE KEY-----'), /有效/)
})
test('result import validates every field, duplicate blocks and fingerprints', () => {
  const r = parseResult('some logs\n' + block()); assert.equal(r.port,2222); assert.equal(r.addresses.length,2)
  for (const bad of [block()+block(),block().replace('port=2222','port=0'),block().replace('user=ubuntu','user=x;evil'),block().replace(fp,''),block().replace('version=1','version=2'),block().replace('port=2222','port=2222\nport=22')]) assert.throws(() => parseResult(bad))
})
test('explicit key creation is exclusive; script pairing reads only the selected public key', async t => {
  const { manager } = fixture(t)
  await assert.rejects(manager.createKey({confirmed:false}), /确认/)
  assert(!fs.existsSync(manager.dir))
  const created = await manager.createKey({confirmed:true})
  assert.equal(fs.statSync(created.identity).mode & 0o777,0o600)
  await assert.rejects(manager.createKey({confirmed:true}), /已存在/)
  const generated = await manager.setupScript({platform:'linux',identity:created.identity})
  assert(!generated.script.includes('PRIVATE KEY'))
  const id = generated.script.match(/PAIRING_ID='([^']+)'/)[1]
  const imported = manager.importSetup({result:block('linux',id)})
  assert.equal(imported.identity,created.identity)
  await assert.rejects(manager.setupScript({platform:'linux',identity:created.identity+'.pub'}), /私钥/)
  assert.throws(() => manager.importSetup({result:block()}), /不属于/)
  manager.pairings.get(id).at = 0
  assert.throws(() => manager.importSetup({result:block('linux',id)}), /24小时/)
})
test('Unix key installation is idempotent, preserves restricted keys and refuses symlinks', t => {
  const { home } = fixture(t)
  const source = generate('linux',key,pairing).script
  const start = source.indexOf('SSH_DIR='), end = source.indexOf('LOGIN_USER=')
  const installation = 'set -euo pipefail\nPUBLIC_KEY=' + "'" + publicKey(key).text + "'\n" + source.slice(start,end)
  const dir = path.join(home,'.ssh'); fs.mkdirSync(dir,{mode:0o700})
  const authorized = path.join(dir,'authorized_keys'), initial = 'existing unrelated key\n'
  fs.writeFileSync(authorized,initial)
  const run = () => spawnSync('/bin/bash',['-c',installation],{env:{...process.env,HOME:home},encoding:'utf8'})
  assert.equal(run().status,0)
  const once = fs.readFileSync(authorized,'utf8'); assert(once.startsWith(initial))
  assert.equal(run().status,0); assert.equal(fs.readFileSync(authorized,'utf8'),once)
  fs.writeFileSync(authorized,'from="192.0.2.1" '+publicKey(key).text+'\n')
  assert.equal(run().status,0); assert(!fs.readFileSync(authorized,'utf8').startsWith('\n'))
  fs.unlinkSync(authorized); fs.symlinkSync(path.join(home,'other'),authorized)
  assert.notEqual(run().status,0)
})
