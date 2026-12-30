'use strict'
const test = require('node:test'), assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { build } = require('../src/device-guide')
const opts = { alias: 'mini', hostname: '192.0.2.10', user: 'ubuntu', port: 2222 }
test('onboarding generates concrete commands using host, port, key and saved alias', () => {
  const guide = build({ ...opts, identity: '~/.ssh/my key' })
  assert.equal(guide.key, '~/.ssh/my key')
  assert.match(guide.steps[1].command, /ssh-copy-id.*my key\.pub.*-p 2222.*ubuntu@192\.0\.2\.10/)
  assert.match(guide.steps[2].command, /ssh -p 2222 -i/)
  assert.equal(build({ ...opts, saved: true }).steps[2].command, "ssh 'mini'")
  assert.match(guide.fallback, />>/); assert.match(guide.fallback, /my key\.pub/)
  assert(!guide.fallback.includes('StrictHostKeyChecking=no'))
})
test('missing host details never produce copyable placeholder connection commands', () => {
  const guide = build({})
  assert.equal(guide.steps[1].command, null); assert.equal(guide.steps[2].command, null); assert.equal(guide.fallback, null)
  assert.match(guide.steps[0].command, /id_ed25519_catmux/)
  assert.match(guide.steps[0].command, /\[ -e .* \] \|\| \[ -e /)
})
test('all generated commands are shell-valid even for unusual key paths', () => {
  for (const identity of ['~/.ssh/id_ed25519', "/tmp/key with 'quote' and $(do-not-run)"]) {
    const guide = build({ ...opts, identity, transport: 'udp' })
    for (const command of [...guide.steps.map(s => s.command), guide.fallback]) {
      const r = spawnSync('/bin/sh', ['-n'], { input: command, encoding: 'utf8' })
      assert.equal(r.status, 0, r.stderr)
    }
  }
})
