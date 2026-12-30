'use strict'
const test = require('node:test'), assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { RemoteService } = require('../src/remote-service')
const { RemoteConnections } = require('../src/remote-connections')
const P = require('../src/remote-protocol')
function fixture(t) {
  let record = { ...P.newSession({ host: 'macmini', project: '/test', tool: 'shell', transport: 'udp' }), status: 'detached' }
  const service = new RemoteService({ get: () => record, put: s => { record = s }, list: () => [record] })
  service.bins = { ssh: '/usr/bin/ssh', tssh: '/fixture/tssh' }
  service.inspect = async () => ({ name: record.tmux })
  service.create = async () => { throw new Error('must not recreate') }
  const procs = [], specs = []
  const links = new RemoteConnections(service, (file, args) => {
    const p = new EventEmitter(); p.resize = () => {}; p.write = () => {}; p.killed = false
    p.kill = () => { p.killed = true; p.emit('exit', { exitCode: 1 }) }
    procs.push(p); specs.push({ file, args }); return p
  })
  t.after(() => links.close())
  return { links, service, procs, specs, id: record.id }
}
test('split tmux TTY errors stop retries without falsely reporting connected', async t => {
  const f = fixture(t); await f.links.connect(f.id)
  const p = f.procs[0], states = []
  f.links.on('event', e => { if (e.type === 'state') states.push(e.status) })
  p.emit('data', `\x1b]777;AIHUB_READY:${f.id}\x07open terminal fai`)
  p.emit('data', 'led: not a terminal\r\n')
  assert.equal(f.links.snapshot(f.id).status, 'blocked')
  assert.match(f.links.snapshot(f.id).detail, /SSH TCP/)
  assert(!states.includes('connected')); assert(p.killed)
  assert.equal(f.links.links.get(f.id).desired, false)
  assert(!f.links.links.get(f.id).timer)
})
test('large initial redraw confirms tmux even when marker is outside tail buffer', async t => {
  const f = fixture(t); await f.links.connect(f.id)
  f.procs[0].emit('data', `\x1b]777;AIHUB_READY:${f.id}\x07\x1b[2J` + 'x'.repeat(10000) + 'open terminal failed: not a terminal')
  assert.equal(f.links.snapshot(f.id).status, 'connected')
  // An agent discussing this error after attach must not disconnect the user.
  f.procs[0].emit('data', 'open terminal failed: not a terminal')
  assert(!f.procs[0].killed)
})
test('explicit TCP switch preserves task identity and replaces only local transport', async t => {
  const f = fixture(t); await f.links.connect(f.id)
  const original = { ...f.service.get(f.id) }
  await f.links.connect(f.id, { transport: 'ssh' })
  assert(f.procs[0].killed); assert.equal(f.specs[1].file, '/usr/bin/ssh')
  assert.deepEqual(f.service.get(f.id), { ...original, transport: 'ssh' })
  assert(!f.specs[1].args.includes('--udp'))
  await assert.rejects(f.links.connect(f.id, { transport: 'invalid' }))
  assert.equal(f.procs.length, 2)
})
test('disconnect and backend close release only their reported tmux client PID', async t => {
  const f = fixture(t), cleaned = []
  f.service.detachTerminalClients = async (id, pids) => { cleaned.push({ id, pids }); return { count: 1 } }
  await f.links.connect(f.id)
  f.procs[0].emit('data', `\x1b]777;AIHUB_CLIENT:${f.id}:12345\x07\x1b]777;AIHUB_READY:${f.id}\x07\x1b[2J`)
  f.links.disconnect(f.id)
  await f.links.links.get(f.id).cleanup
  assert.deepEqual(cleaned, [{ id: f.id, pids: [12345] }])
  await f.links.connect(f.id)
  f.procs[1].emit('data', `\x1b]777;AIHUB_CLIENT:${f.id}:12346\x07\x1b]777;AIHUB_READY:${f.id}\x07\x1b[2J`)
  await f.links.close()
  assert.deepEqual(cleaned[1], { id: f.id, pids: [12346] })
})
test('client metadata arriving after disconnect still cleans the old client', async t => {
  const f = fixture(t), cleaned = []
  f.service.detachTerminalClients = async (_id, pids) => { cleaned.push(...pids) }
  await f.links.connect(f.id)
  f.links.disconnect(f.id)
  f.procs[0].emit('data', `\x1b]777;AIHUB_CLIENT:${f.id}:12347\x07`)
  await f.links.close()
  assert.deepEqual(cleaned, [12347])
})
