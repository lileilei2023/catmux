'use strict'
;(() => {
  const quote = s => "'" + String(s).replace(/'/g, "'\\''") + "'"
  const file = s => s.startsWith('~/') ? (/^[A-Za-z0-9_./ -]+$/.test(s.slice(2)) ? '"$HOME/' + s.slice(2) + '"' : '"$HOME"/' + quote(s.slice(2))) : quote(s)
  function build({ alias, hostname, user, port = 22, identity = '', defaultKey = '', saved = false, transport = 'ssh' }) {
    const key = identity || defaultKey || '~/.ssh/id_ed25519_catmux', pub = key + '.pub'
    const target = `${user}@${hostname}`
    const valid = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(user || '') && /^[A-Za-z0-9][A-Za-z0-9.:%_-]*$/.test(hostname || '') && Number.isInteger(Number(port)) && +port >= 1 && +port <= 65535
    const validAlias = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(alias || '') && alias !== 'local'
    const direct = valid ? `ssh -p ${port} -i ${file(key)} ${quote(target)}` : null
    const connect = saved && validAlias ? `ssh ${quote(alias)}` : direct
    const steps = [
      { title: '1 · 本机 Mac：准备并解锁密钥', note: `使用 ${key}（私钥）和 ${pub}（公钥）。已有密钥可跳过生成。生成时按提示设置密钥口令，ssh-add 会交互解锁。已有文件不会覆盖；只有私钥、没有 .pub 时请管理员协助恢复公钥。`,
        command: `mkdir -p "$HOME/.ssh"\nif [ -e ${file(key)} ] || [ -e ${file(pub)} ]; then\n  printf '%s\\n' '密钥文件已存在，跳过生成，不覆盖'\nelse\n  ssh-keygen -t ed25519 -f ${file(key)} -C 'catmux'\nfi\nssh-add --apple-use-keychain ${file(key)}` },
      { title: '2 · 本机 Mac：把公钥安装到远端', note: '仅首次配置时需要。先向管理员核对主机指纹，一致后才输入 yes；服务器密码只在终端输入，不会保存到 Catmux。显示 Number of key(s) added 表示已安装；已有公钥时提示跳过也是正常的。已能用此密钥登录可跳过。',
        command: valid ? `ssh-copy-id -i ${file(pub)} -p ${port} ${quote(target)}` : null },
      { title: '3 · 本机 Mac：验证登录', note: saved ? '设备已保存，可以用别名登录。出现远端提示符即成功；输入 exit 返回本机，再点击页面“测试 SSH 连接”。' : '先验证密钥登录。完成后将此密钥用于上方配置并保存，设备会进入下拉框。输入 exit 返回本机。', command: connect }
    ]
    if (transport === 'udp') steps.push({ title: '可选 · 本机 Mac：准备 tssh', note: 'UDP 还需要远端 tsshd 和网络支持。先确保普通 SSH 登录成功；远端安装方式请按对应操作系统选择，不能只安装本机 tssh。', command: `brew install trzsz-ssh\n${connect ? `${connect} 'command -v tmux; command -v python3; command -v tsshd'` : '# 填写主机信息后生成远端检查命令'}` })
    return { key, pub, valid, steps, fallback: valid ? `cat ${file(pub)} | ssh -p ${port} ${quote(target)} 'umask 077; mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" && touch "$HOME/.ssh/authorized_keys" && chmod 600 "$HOME/.ssh/authorized_keys" && { printf "\\n"; cat; } >> "$HOME/.ssh/authorized_keys"'` : null }
  }
  if (typeof module !== 'undefined') module.exports = { build }
  if (typeof window !== 'undefined') window.CatmuxDeviceGuide = { build }
})()
