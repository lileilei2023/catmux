// Saidone on the other machine: put there, started and stopped over SSH.
//
//   ~/.saidone/resident/app-<version>/        what runs; `app` points at the current one
//   ~/.saidone/resident/deps-<hash>/          its packages
//   ~/.saidone/resident/data/                 the data while Saidone runs there
//   ~/.saidone/resident/{run.sh,run.pid,node.pid,stop,service.log}
//
// It is started from an SSH login and not by the system's service manager: only
// there do Claude's sign-in and the folders on other disks work the way they do
// for chats reached over SSH. After a restart of that machine this computer starts
// it again, as soon as it gets through.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PlaceCheck, RemoteHost } from '@relay/shared';
import { buildSshBaseArgs, formatSshDestination, shellQuote, type ExecRemoteCommandOptions } from '../runners/remote/ssh-control.js';
import { posixCommand, shellExec } from '../runners/tmux.js';
import { ROOT, describeBundle, stageApp, stageDeps, type Bundle } from './bundle.js';

const DIR = '"$HOME/.saidone/resident"';
const COPY_MS = 10 * 60_000;
/** Folders beside the database that belong to it. Files for people stay where the chats put them. */
const MEDIA = ['attachments', 'transcript-media'];

// Starts Saidone again when it ends by itself, and ends with it when asked to.
const RUN_SH = `#!/bin/sh
cd "$(dirname "$0")" || exit 1
echo $$ > run.pid; N=0
trap 'kill "$CHILD" 2>/dev/null' TERM INT HUP
while [ ! -f stop ]; do
  [ "$(wc -c < service.log 2>/dev/null || echo 0)" -gt 5000000 ] && mv service.log service.log.1
  node --no-warnings=ExperimentalWarning app/apps/server/dist/index.js >> service.log 2>&1 &
  CHILD=$!; echo $CHILD > node.pid
  command -v caffeinate >/dev/null 2>&1 && caffeinate -i -w $CHILD &
  wait $CHILD; while kill -0 $CHILD 2>/dev/null; do wait $CHILD; done
  N=$((N+1)); echo $N > ended
  [ -f stop ] || sleep 3
done
rm -f run.pid node.pid ended
`;
/** A process number can be somebody else's after a restart of the machine. */
const ALIVE = `alive() { P=$(cat "$1" 2>/dev/null); [ -n "$P" ] && ps -p "$P" -o command= 2>/dev/null | grep -qE 'run\\.sh|app/apps/server/dist/index\\.js'; }
`;

export class PlaceError extends Error {}

export class Target {
  private bundle: Bundle | null = null;

  constructor(
    readonly host: RemoteHost,
    private readonly ssh: ExecRemoteCommandOptions = {},
    private readonly root = ROOT,
    private readonly env: NodeJS.ProcessEnv = {},
  ) {}

  describe(): Bundle {
    this.bundle ??= describeBundle(this.root);
    return this.bundle;
  }

  private async run(script: string, what: string, timeoutMs = 30_000, stdin?: string): Promise<string> {
    const res = await shellExec(this.host, this.ssh)(script, { timeoutMs, stdin });
    if (res.exitCode !== 0) {
      // Without a word from the command, Node repeats the whole command instead.
      const said = res.stderr.startsWith('Command failed') ? '' : res.stderr.trim().split('\n').at(-1);
      throw new PlaceError(`${what}：${(said || `退出码 ${res.exitCode}`).slice(0, 300)}`);
    }
    return res.stdout;
  }

  /** ssh with a stream on one side and tar on the other. */
  private pipe(direction: 'up' | 'down', tarArgs: string[], script: string, what: string): Promise<void> {
    const args = [...buildSshBaseArgs(this.host, { ...this.ssh, interactivePty: false, batchMode: true }), '-T', formatSshDestination(this.host), posixCommand(script)];
    return new Promise((resolve, reject) => {
      const env = { ...process.env, COPYFILE_DISABLE: '1' };
      const ssh = spawn(this.ssh.sshBinary ?? 'ssh', args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
      const tar = spawn('tar', tarArgs, { env, stdio: ['pipe', 'pipe', 'pipe'] });
      let said = '';
      const codes: Array<number | null> = [];
      const timer = setTimeout(() => { ssh.kill(); tar.kill(); }, COPY_MS);
      const ended = (code: number | null) => {
        codes.push(code);
        if (code !== 0) { ssh.kill(); tar.kill(); }
        if (codes.length < 2) return;
        clearTimeout(timer);
        if (codes.every((c) => c === 0)) resolve(); else reject(new PlaceError(`${what}：${said.trim().split('\n').at(-1)?.slice(0, 300) || '传输中断'}`));
      };
      for (const p of [ssh, tar]) {
        p.on('error', (err) => { said += `\n${err.message}`; ended(1); });
        p.on('close', ended);
        p.stderr.on('data', (d: Buffer) => { said = (said + d.toString()).slice(-4000); });
        p.stdin.on('error', () => {});
      }
      if (direction === 'up') { tar.stdin.end(); tar.stdout.pipe(ssh.stdin); ssh.stdout.resume(); }
      else { ssh.stdin.end(); ssh.stdout.pipe(tar.stdin); tar.stdout.resume(); }
    });
  }

  /** Looks without changing anything. */
  async check(others: RemoteHost[] = []): Promise<PlaceCheck[]> {
    const reach = others.map((h, i) => {
      const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'StrictHostKeyChecking=accept-new', '-p', String(h.port), ...(h.proxy_jump ? ['-J', h.proxy_jump] : []), `${h.username}@${h.host}`, 'true'];
      return `(ssh ${args.map(shellQuote).join(' ')} </dev/null >/dev/null 2>&1 && echo "@@reach ${i}") &`;
    }).join('\n');
    const res = await shellExec(this.host, this.ssh)(`echo @@here
echo "@@node $(node -p 'process.platform+" "+process.arch+" "+process.versions.node' 2>/dev/null)"
node -e "require('node:sqlite')" >/dev/null 2>&1 && echo @@sqlite
for X in tmux git python3 curl tar; do command -v $X >/dev/null 2>&1 || echo "@@missing $X"; done
mkdir -p ${DIR} 2>/dev/null && [ -w ${DIR} ] && echo "@@free $(df -Pk ${DIR} | awk 'NR==2 {print $4}')"
${ALIVE}cd ${DIR} 2>/dev/null && alive run.pid && echo @@running
${reach}
wait
echo @@end`, { timeoutMs: 30_000 });
    const out = res.stdout;
    if (!out.includes('@@end')) return [{ label: '连接', state: 'stop', detail: `连不上「${this.host.name}」：${res.stderr.trim().split('\n').at(-1)?.slice(0, 200) || '没有回应'}` }];
    const [platform = '', arch = '', node = ''] = (/^@@node (.*)$/m.exec(out)?.[1] ?? '').split(' ');
    const missing = [...out.matchAll(/^@@missing (.+)$/gm)].map((m) => m[1]);
    const freeMb = Number(/^@@free (\d+)/m.exec(out)?.[1] ?? 0) / 1024;
    const unreached = others.filter((_h, i) => !new RegExp(`^@@reach ${i}$`, 'm').test(out));
    const same = platform === process.platform && arch === process.arch;
    return [
      { label: '连接', state: 'ok', detail: `能连上「${this.host.name}」` },
      !platform ? { label: 'Node.js', state: 'stop', detail: '那边没有装 Node.js，装 22.13 或更新的版本后再试' }
        : !/^@@sqlite$/m.test(out) ? { label: 'Node.js', state: 'stop', detail: `那边是 Node.js ${node}，需要 22.13 或更新的版本` }
          : !same ? { label: '系统', state: 'stop', detail: `两台机器的系统或芯片不同（这边 ${process.platform} ${process.arch}，那边 ${platform} ${arch}），目前还不支持` }
            : { label: 'Node.js', state: 'ok', detail: `版本 ${node}` },
      missing.length ? { label: '工具', state: 'stop', detail: `那边缺 ${missing.join('、')}` } : { label: '工具', state: 'ok', detail: 'tmux、git 等都齐了' },
      freeMb > 1024 ? { label: '空间', state: 'ok', detail: `剩 ${Math.round(freeMb / 1024)} GB` } : { label: '空间', state: 'stop', detail: '那边的用户目录写不进去，或剩余空间不到 1 GB' },
      ...(/^@@running$/m.test(out) ? [{ label: '已有服务', state: 'stop' as const, detail: '那边已经有一个常驻的 Saidone 在运行，可能是另一台电脑装的' }] : []),
      ...(unreached.length ? [{ label: '其他设备', state: 'warn' as const, detail: `从那边连不上 ${unreached.map((h) => `「${h.name}」`).join('、')}，这些设备上的项目在常驻模式下用不了` }] : []),
    ];
  }

  /** Puts this version there, unless it is there already. Nothing running is touched. */
  async install(): Promise<void> {
    const { version, deps } = this.describe();
    const has = await this.run(`mkdir -p ${DIR}/data && chmod 700 ${DIR} ${DIR}/data && cd ${DIR} || exit 1
[ -f app-${version}/READY ] && echo @@app; [ -f deps-${deps}/READY ] && echo @@deps; true`, '没能准备目录');
    const put = async (name: string, stage: (dir: string) => void) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'saidone-app-'));
      try {
        stage(tmp);
        await this.pipe('up', ['-czf', '-', '-C', tmp, '.'], `cd ${DIR} && rm -rf ${name}.new && mkdir ${name}.new && tar -xzf - -C ${name}.new && touch ${name}.new/READY && rm -rf ${name} && mv ${name}.new ${name}`, '没能把 Saidone 传过去');
      } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    };
    if (!has.includes('@@deps')) await put(`deps-${deps}`, (dir) => stageDeps(this.root, dir));
    if (!has.includes('@@app')) await put(`app-${version}`, (dir) => stageApp(this.root, dir));
    await this.run(`cd ${DIR} && ln -sfn ../deps-${deps}/node_modules app-${version}/node_modules
cat > run.sh.new && mv run.sh.new run.sh`, '没能写好启动脚本', 30_000, RUN_SH);
  }

  /** The version that starts next. Older ones are cleared away, except the one before. */
  private async select(): Promise<void> {
    const { version, deps } = this.describe();
    await this.run(`cd ${DIR} || exit 1
OLD=$(readlink app 2>/dev/null)
rm -f app && ln -s app-${version} app || exit 1
KEEP=$(readlink "$OLD/node_modules" 2>/dev/null)
for D in app-*; do case "$D" in app-${version}|"$OLD") ;; *) rm -rf "$D";; esac; done
for D in deps-*; do case "../$D/node_modules" in "../deps-${deps}/node_modules"|"$KEEP") ;; *) rm -rf "$D";; esac; done; true`, '没能切到新版本');
  }

  /** The version installed as current there. */
  async installed(): Promise<string | null> {
    return /@@v app-(\w+)/.exec(await this.run(`echo "@@v $(readlink ${DIR}/app 2>/dev/null)"`, '没能读取那边的版本'))?.[1] ?? null;
  }

  /** A port nobody uses there; Saidone's usual one if possible. */
  async freePort(wanted: number): Promise<number> {
    const out = await this.run(`node -e '
const net=require("node:net");const go=(p,n)=>{const s=net.createServer();s.once("error",()=>n?go(p+1,n-1):process.exit(1));s.listen(p,"127.0.0.1",()=>{console.log("@@port "+p);s.close()})};go(${Math.floor(wanted)},30)'`, '没找到能用的端口');
    const port = Number(/@@port (\d+)/.exec(out)?.[1]);
    if (!port) throw new PlaceError('那边没有空闲端口');
    return port;
  }

  /** The data of a Saidone that is stopped here; what was there before is kept aside. */
  async sendData(dbCopy: string, dataDir: string, hash: string): Promise<void> {
    const tmp = fs.mkdtempSync(path.join(path.dirname(dbCopy), 'send-'));
    try {
      fs.renameSync(dbCopy, path.join(tmp, 'relay.sqlite'));
      const token = path.join(dataDir, 'hook-token');
      if (fs.existsSync(token)) fs.copyFileSync(token, path.join(tmp, 'hook-token'));
      for (const name of MEDIA) if (fs.existsSync(path.join(dataDir, name))) fs.cpSync(path.join(dataDir, name), path.join(tmp, name), { recursive: true });
      await this.pipe('up', ['-czf', '-', '-C', tmp, '.'], `cd ${DIR} && rm -rf data.new && mkdir -m 700 data.new && tar -xzf - -C data.new`, '没能把数据传过去');
      // Files that chats there have made for people are where remote chats put them.
      await this.run(`cd ${DIR} || exit 1
H=$(node -e 'const c=require("node:crypto").createHash("sha256");c.update(require("node:fs").readFileSync("data.new/relay.sqlite"));console.log(c.digest("hex"))')
[ "$H" = ${hash} ] || { echo 传过去的数据和原来的不一致 >&2; exit 1; }
mkdir -p "$HOME/.relay/out" && ln -s "$HOME/.relay/out" data.new/out || exit 1
rm -rf data.old; [ -d data ] && mv data data.old; mv data.new data`, '没能放好数据');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }

  /** The data of a Saidone that is stopped there, into an empty folder here. */
  async fetchData(into: string): Promise<void> {
    await this.pipe('down', ['-xzf', '-', '-C', into], `cd ${DIR}/data && node -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("relay.sqlite");d.exec("PRAGMA wal_checkpoint(TRUNCATE)");d.close()' >/dev/null 2>&1 && tar -czf - relay.sqlite $(ls -d ${MEDIA.join(' ')} 2>/dev/null)`, '没能把数据取回来');
  }

  /** Starts it, or leaves it alone when it runs. Returns once it answers. */
  async start(port: number): Promise<void> {
    await this.select();
    const env = Object.entries({ ...this.env, RELAY_PORT: String(port), SAIDONE_RESIDENT: '1' }).map(([k, v]) => `${k}=${shellQuote(String(v))}`).join(' ');
    await this.run(`${ALIVE}cd ${DIR} || exit 1
if ! alive run.pid; then
  rm -f stop node.pid ended
  export ${env} RELAY_DB_PATH="$PWD/data/relay.sqlite"; unset RELAY_DEFAULT_PROJECT_CWD
  nohup sh "$PWD/run.sh" </dev/null >/dev/null 2>&1 &
fi
I=0; while [ $I -lt 80 ]; do curl --noproxy '*' -fsS -m 3 http://127.0.0.1:${port}/api/health 2>/dev/null | grep -q '"ok":true' && alive node.pid && exit 0
  [ "$(cat ended 2>/dev/null || echo 0)" -ge 3 ] && break; sleep 0.5; I=$((I+1)); done
tail -n 3 service.log >&2; exit 1`, '那边的 Saidone 没有启动成功', 70_000);
  }

  /** Returns once it has really ended; two must never work on the same chats. */
  async stop(): Promise<void> {
    await this.run(`${ALIVE}cd ${DIR} 2>/dev/null || exit 0
touch stop
alive node.pid && kill -TERM "$P"
I=0; while { alive node.pid || alive run.pid; } && [ $I -lt 60 ]; do sleep 0.5; I=$((I+1))
  [ $I = 40 ] && { alive node.pid && kill -KILL "$P"; alive run.pid && kill -TERM "$P"; }; done
if alive node.pid || alive run.pid; then echo 那边的 Saidone 停不下来 >&2; exit 1; fi; true`, '没能停掉那边的 Saidone', 50_000);
  }
}
