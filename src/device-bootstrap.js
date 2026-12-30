'use strict'
const fs = require('fs'), path = require('path'), crypto = require('crypto'), net = require('net')
function publicKey(text) {
  const m = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) ([A-Za-z0-9+/]+={0,2})(?: [^\r\n]*)?$/.exec(text.trim())
  if (!m || text.length > 16384) throw new Error('请选择有效的 OpenSSH .pub 公钥；不接受私钥或 authorized_keys 限制选项')
  const bytes = Buffer.from(m[2], 'base64')
  if (bytes.length < 12 || bytes.readUInt32BE(0) !== m[1].length || bytes.subarray(4, 4 + m[1].length).toString() !== m[1]) throw new Error('公钥编码无效')
  if (m[1] === 'ssh-ed25519' && (bytes.length !== 51 || bytes.readUInt32BE(15) !== 32)) throw new Error('Ed25519 公钥长度无效')
  return { text: `${m[1]} ${m[2]} catmux`, fingerprint: 'SHA256:' + crypto.createHash('sha256').update(bytes).digest('base64').replace(/=+$/, '') }
}
function generate(platform, key, pairing) {
  if (!['macos', 'linux', 'windows'].includes(platform)) throw new Error('请选择远端系统')
  if (!/^[a-f0-9-]{36}$/.test(pairing)) throw new Error('配对标识无效')
  const parsed = publicKey(key)
  const ext = platform === 'windows' ? 'ps1' : 'sh'
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', `device-setup-${platform}.${ext}`), 'utf8')
  return { filename: `catmux-setup-${platform}.${ext}`, script: source.replaceAll('@@PUBLIC_KEY@@', parsed.text).replaceAll('@@PAIRING_ID@@', pairing).replaceAll('@@KEY_FINGERPRINT@@', parsed.fingerprint), fingerprint: parsed.fingerprint }
}
function parseResult(text) {
  if (typeof text !== 'string' || text.length > 32768) throw new Error('请粘贴脚本输出的完整结果块')
  const blocks = [...text.matchAll(/(?:^|\n)CATMUX_DEVICE_BEGIN\r?\n([\s\S]*?)\r?\nCATMUX_DEVICE_END(?=\r?\n|$)/g)]
  if ((text.match(/^CATMUX_DEVICE_BEGIN\r?$/gm) || []).length !== 1 || (text.match(/^CATMUX_DEVICE_END\r?$/gm) || []).length !== 1) throw new Error('需要一个完整的 CATMUX_DEVICE_BEGIN / END 结果块')
  if (blocks.length !== 1) throw new Error('需要一个完整的 CATMUX_DEVICE_BEGIN / END 结果块')
  const fields = {}
  for (const line of blocks[0][1].split(/\r?\n/)) {
    const match = /^([a-z]+)=(.*)$/.exec(line)
    if (!match || Object.hasOwn(fields, match[1])) throw new Error('结果块含有无效或重复字段')
    fields[match[1]] = match[2].trim()
  }
  if (fields.version !== '1' || !['linux', 'macos', 'windows'].includes(fields.platform) || !/^[a-f0-9-]{36}$/.test(fields.pairing || '')) throw new Error('结果块版本或系统无效')
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/.test(fields.user || '')) throw new Error('该用户名暂不支持；Windows 当前只支持普通本地用户名，不支持域账号')
  const port = Number(fields.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('结果中的 SSH 端口无效')
  const addresses = [...new Set((fields.addresses || '').split(/[\s,]+/).filter(Boolean))]
  if (!addresses.length || addresses.length > 32 || addresses.some(a => !(net.isIP(a) || /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/.test(a)))) throw new Error('结果中的地址无效或为空')
  const fingerprints = (fields.fingerprints || '').split(',').filter(Boolean)
  if (!fingerprints.length || fingerprints.length > 10 || fingerprints.some(f => !/^SHA256:[A-Za-z0-9+/]{43}$/.test(f))) throw new Error('缺少有效主机指纹。请先开启 SSH 服务生成主机密钥，再执行脚本。')
  return { pairing: fields.pairing, platform: fields.platform, user: fields.user, addresses, port, fingerprints }
}
module.exports = { publicKey, generate, parseResult }
