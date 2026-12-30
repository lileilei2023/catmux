import type { RemoteHost } from '@relay/shared';
import { execRemoteCommand, shellQuote, shellQuoteRemotePath, type ExecRemoteCommandOptions } from './ssh-control.js';

// Pass the path as data to POSIX sh. NUL records preserve spaces and ignore SSH banners.
const listScript = `
dir=$1
prefix=
if [ ! -d "$dir" ]; then
  case "$dir" in */) exit 2 ;; esac
  prefix=\${dir##*/}
  dir=\${dir%/*}
  dir=\${dir:-/}
fi
[ -r "$dir" ] && [ -x "$dir" ] && cd "$dir" || exit 2
printf '\\000RELAY_DIRS\\000%s\\000' "$PWD"
count=0
for entry in ./* ./.[!.]* ./..?*; do
  [ -d "$entry" ] || continue
  name=\${entry#./}
  case "$name" in "$prefix"*) ;; *) continue ;; esac
  printf '%s\\000' "$name"
  count=$((count+1))
  [ "$count" -lt 201 ] || break
done
`;

export async function listRemoteDirectories(host: RemoteHost, path: string, opts?: ExecRemoteCommandOptions) {
  const command = `/bin/sh -c ${shellQuote(listScript)} sh ${shellQuoteRemotePath(path)}`;
  const result = await execRemoteCommand(host, command, { ...opts, timeoutMs: 8000, maxBuffer: 256 * 1024 });
  if (result.exitCode === 2) throw new Error('远端目录不存在或无权访问');
  const records = result.stdout.split('\0RELAY_DIRS\0')[1];
  if (result.exitCode !== 0 || !records) throw new Error('无法读取目录，请检查 SSH 连接及认证');
  const [base, ...names] = records.split('\0');
  const directories = names.filter(name => name && !/[\x00-\x1f\x7f]/.test(name));
  return { base, directories: directories.slice(0, 200), truncated: directories.length > 200 };
}
