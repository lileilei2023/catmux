import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { isSafeRelativePath } from '../git/index.js';
import { shellQuote, shellQuoteRemotePath } from '../runners/remote/index.js';
import { executor } from './artifact-files.js';
import type { RouteContext } from './context.js';

/**
 * One script for this machine and for SSH. Folders are opened one by one without following links, and
 * everything happens relative to them, so nothing swapped in meanwhile leads out of the workspace.
 */
const SCRIPT = String.raw`
import errno,json,os,re,stat,subprocess,sys,time,unicodedata
from urllib.parse import quote
MAC=sys.platform=="darwin"
DIR=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
try:
    import ctypes
    LIBC=ctypes.CDLL(None,use_errno=True)
except Exception:
    LIBC=None
class No(Exception): pass

def look(fd,name): return os.stat(name,dir_fd=fd,follow_symlinks=False)
def parent(path):
    parts=path.split("/")
    fd=os.open(".",os.O_RDONLY|os.O_DIRECTORY)
    for part in parts[:-1]:
        try: child=os.open(part,DIR,dir_fd=fd)
        except OSError as e: raise No("gone" if e.errno==errno.ENOENT else "parent")
        os.close(fd)
        fd=child
    return fd,parts[-1]

def move(sfd,s,dfd,d):
    """Renames, and fails when the target exists."""
    call=getattr(LIBC,"renameatx_np" if MAC else "renameat2",None) if LIBC else None
    if call:
        here=-2 if MAC else -100
        call.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_int,ctypes.c_char_p,ctypes.c_uint]
        if call(sfd,os.fsencode(s),here if dfd is None else dfd,os.fsencode(d),4 if MAC else 1)==0: return
        code=ctypes.get_errno()
        if code not in (errno.EINVAL,errno.ENOSYS,errno.ENOTSUP,errno.EOPNOTSUPP): raise OSError(code,os.strerror(code))
    # Some file systems, such as exFAT, cannot do it in one step.
    try: look(dfd,d)
    except FileNotFoundError: os.rename(s,d,src_dir_fd=sfd,dst_dir_fd=dfd)
    else: raise FileExistsError(errno.EEXIST,"exists")

def attributes(src,dst,info):
    done=False
    if MAC and LIBC:
        try: done=LIBC.fcopyfile(src,dst,None,7)==0
        except Exception: pass
    if not done:
        try: os.fchmod(dst,stat.S_IMODE(info.st_mode))
        except OSError: pass
    try: os.utime(dst,ns=(info.st_atime_ns,info.st_mtime_ns))
    except OSError: pass

def copy(sfd,s,dfd,d,made):
    info=look(sfd,s)
    if stat.S_ISLNK(info.st_mode):
        os.symlink(os.readlink(s,dir_fd=sfd),d,dir_fd=dfd)
        made.append(d)
    elif stat.S_ISDIR(info.st_mode):
        src=os.open(s,DIR,dir_fd=sfd)
        try:
            names=os.listdir(src)
            os.mkdir(d,0o700,dir_fd=dfd)
            made.append(d)
            dst=os.open(d,DIR,dir_fd=dfd)
            try:
                for name in names: copy(src,name,dst,name,made)
                attributes(src,dst,info)
            finally: os.close(dst)
        finally: os.close(src)
    elif stat.S_ISREG(info.st_mode):
        src=os.open(s,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=sfd)
        try:
            dst=os.open(d,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=dfd)
            made.append(d)
            try:
                while True:
                    part=memoryview(os.read(src,1<<20))
                    if not part: break
                    while part: part=part[os.write(dst,part):]
                attributes(src,dst,info)
            finally: os.close(dst)
        finally: os.close(src)
    else: raise No("special")

def remove(fd,name):
    if not stat.S_ISDIR(look(fd,name).st_mode): return os.unlink(name,dir_fd=fd)
    child=os.open(name,DIR,dir_fd=fd)
    try:
        try: os.fchmod(child,0o700)
        except OSError: pass
        for x in os.listdir(child): remove(child,x)
    finally: os.close(child)
    os.rmdir(name,dir_fd=fd)

def copy_new(sfd,s,dfd,d):
    """All of it or nothing; FileExistsError only when the name itself is taken."""
    made=[]
    try: copy(sfd,s,dfd,d,made)
    except BaseException as e:
        if made:
            try: remove(dfd,d)
            except OSError: pass
            if isinstance(e,FileExistsError): raise No("failed")
        raise

def split(fd,name): return (name,"") if stat.S_ISDIR(look(fd,name).st_mode) else os.path.splitext(name)

def volume_trash(fd):
    """The trash of an external disk, next to its files."""
    place=os.getcwd()
    while not os.path.ismount(place): place=os.path.dirname(place)
    top=os.path.join(place,".Trashes")
    mine=os.path.join(top,str(os.getuid()))
    try:
        if place=="/" or not stat.S_ISDIR(os.lstat(top).st_mode): return None
        try: os.mkdir(mine,0o700)
        except FileExistsError: pass
        info=os.lstat(mine)
        return mine if stat.S_ISDIR(info.st_mode) and info.st_uid==os.getuid() else None
    except OSError: return None

def trash(fd,name,path):
    stem,ext=split(fd,name)
    def put(folder,notes,how):
        clock=time.strftime("%H.%M.%S")
        for n in range(1000):
            to=name if not n else stem+" "+clock+("" if n==1 else " %d"%n)+ext
            note=notes and os.path.join(notes,to+".trashinfo")
            if note:
                try: out=os.open(note,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
                except FileExistsError: continue
                with os.fdopen(out,"w") as f:
                    f.write("[Trash Info]\nPath=%s\nDeletionDate=%s\n"%(quote(os.fsencode(os.path.join(os.getcwd(),path))),time.strftime("%Y-%m-%dT%H:%M:%S")))
            try:
                how(os.path.join(folder,to))
                return os.path.join(folder,to)
            except BaseException as e:
                if note: os.unlink(note)
                if not isinstance(e,FileExistsError): raise
        raise No("failed")
    notes=None
    if MAC: folder=os.path.expanduser("~/.Trash")
    else:
        base=os.path.join(os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share"),"Trash")
        folder,notes=os.path.join(base,"files"),os.path.join(base,"info")
    try:
        for x in (folder,notes):
            if x: os.makedirs(x,0o700,exist_ok=True)
    except OSError: raise No("notrash")
    rename=lambda to: move(fd,name,None,to)
    try: return put(folder,notes,rename)
    except OSError as e:
        if e.errno!=errno.EXDEV: raise
    spot=volume_trash(fd) if MAC else None
    if spot:
        try: return put(spot,None,rename)
        except OSError: pass
    to=put(folder,notes,lambda to: copy_new(fd,name,None,to))
    try: remove(fd,name)
    except OSError: raise No("leftover")
    return to

def rename(path,to):
    if to.startswith(path+"/"): raise No("inside")
    sfd,s=parent(path)
    look(sfd,s)
    dfd,d=parent(to)
    if path==to: return to
    try: move(sfd,s,dfd,d)
    except FileExistsError:
        # "readme" to "README" meets itself on a disk that ignores case.
        fold=lambda x: unicodedata.normalize("NFC",x).casefold()
        if fold(path)!=fold(to) or not os.path.samestat(look(sfd,s),look(dfd,d)) or d in os.listdir(dfd): raise
        os.rename(s,d,src_dir_fd=sfd,dst_dir_fd=dfd)
    return to

def create(path,directory):
    fd,name=parent(path)
    if directory: os.mkdir(name,dir_fd=fd)
    else: os.close(os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o666,dir_fd=fd))
    return path

def duplicate(path,word):
    fd,name=parent(path)
    stem,ext=split(fd,name)
    stem=re.sub(" "+word+r"( \d+)?$","",stem) or stem
    for n in range(1,1000):
        to=stem+" "+word+("" if n==1 else " %d"%n)+ext
        try: copy_new(fd,name,fd,to)
        except FileExistsError: continue
        return path[:len(path)-len(name)]+to
    raise No("failed")

def listing(limit):
    def git(*args):
        res=subprocess.run(["git","ls-files","-z"]+list(args),stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=15)
        return [x for x in res.stdout.split(b"\0") if x] if res.returncode==0 else []
    found=[]
    more=False
    try:
        gone=set(git("-d"))
        # A nested repository is listed as a folder.
        found=[x for x in dict.fromkeys(git("-co","--exclude-standard")) if x not in gone and not x.endswith(b"/")]
    except (OSError,subprocess.SubprocessError): pass
    if not found:
        end=time.time()+8
        for top,dirs,files in os.walk(b"."):
            dirs[:]=sorted(x for x in dirs if x not in (b"node_modules",b".git",b".relay-data"))
            found+=[os.path.join(top,x)[2:] for x in files]
            if len(found)>limit or time.time()>end:
                more=True
                break
    items=[]
    for x in found[:limit]:
        try: items.append(x.decode("utf-8"))
        except UnicodeDecodeError: pass
    return dict(items=items,truncated=more or len(found)>limit)

def main(root,req):
    try: os.chdir(root)
    except OSError: raise No("root")
    op=req["op"]
    if op=="list": return listing(req["limit"])
    if op=="create": return create(req["path"],req["directory"])
    if op=="rename": return rename(req["path"],req["to"])
    if op=="duplicate": return duplicate(req["path"],req["word"])
    fd,name=parent(req["path"])
    return trash(fd,name,req["path"])

CODES={errno.EEXIST:"exists",errno.ENOTEMPTY:"exists",errno.ENOENT:"gone",errno.EACCES:"denied",errno.EPERM:"denied",errno.EROFS:"denied",
    errno.ENOSPC:"full",errno.EDQUOT:"full",errno.ENAMETOOLONG:"name",errno.EILSEQ:"name",errno.EINVAL:"name"}
try: out=dict(ok=main(sys.argv[1],json.loads(sys.argv[2])))
except No as e: out=dict(no=str(e))
except OSError as e: out=dict(no=CODES.get(e.errno,"failed"))
print(json.dumps(out))
`;

const REFUSALS: Record<string, [number, string]> = {
  exists: [409, '已经有同名的文件或文件夹'],
  gone: [404, '文件或文件夹已经不在了，请刷新'],
  parent: [403, '只能操作项目里的文件，不能经过链接'],
  root: [404, '项目文件夹打不开'],
  denied: [403, '没有权限修改这个文件或文件夹'],
  full: [507, '磁盘空间不够'],
  name: [400, '这个名字不能用'],
  inside: [400, '不能把文件夹移到它自己里面'],
  special: [409, '里面有无法复制的特殊文件'],
  notrash: [409, '这台机器没有可用的废纸篓，文件没有动'],
  leftover: [500, '已放进废纸篓，但原来的没有删干净'],
  failed: [500, '操作没有完成，请刷新后再看'],
};

class Refusal extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const MAX_LISTED = 100_000;
const MAX_FOUND = 50;
const LISTING_TTL_MS = 10_000;
const PRIVATE_FOLDERS = new Set(['.git', '.relay', '.relay-data']);

function checkPath(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Refusal(400, '没有指定文件');
  if (value.includes('\\') || value.split('/').some((x) => PRIVATE_FOLDERS.has(x.toLowerCase())) || !isSafeRelativePath(value)) {
    throw new Refusal(403, '不能操作这个路径：它在项目外面，或受保护');
  }
  return value;
}

/** Lower is better; null is no match. A name counts more than a folder, and letters in a row more than scattered ones. */
export function matchRank(file: string, query: string): number | null {
  const whole = file.toLowerCase();
  const name = whole.slice(whole.lastIndexOf('/') + 1);
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (whole.includes(query)) return 3;
  const scattered = (text: string) => {
    let at = -1;
    for (const char of query) if (char !== ' ' && (at = text.indexOf(char, at + 1)) < 0) return false;
    return true;
  };
  return scattered(name) ? 4 : scattered(whole) ? 5 : null;
}

type Listing = { items: string[]; truncated: boolean };
type Place = { cwd: string; remote_host_id?: string | null };
type Scoped = { Params: { id: string } };

const APPS = { finder: ['-R'], vscode: ['-a', 'Visual Studio Code'], cursor: ['-a', 'Cursor'] } as const;

/** Creating, renaming, copying, trashing and finding files of a project or a chat, here or over SSH. */
export function registerFileOpsRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const listings = new Map<string, { at: number; found: Promise<Listing> }>();
  const keyOf = (root: Place) => JSON.stringify([root.remote_host_id ?? null, root.cwd]);

  async function run<T>(root: Place, request: object, timeoutMs: number): Promise<T> {
    const exec = executor(ctx, { remote_host_id: root.remote_host_id ?? null });
    if (!exec) throw new Refusal(404, 'SSH 设备不存在');
    // Plain ASCII passes any locale; -I keeps Python from importing modules out of the current folder.
    const input = JSON.stringify(request).replace(/[\x7f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
    const res = await exec(`exec python3 -I -X utf8 -c ${shellQuote(SCRIPT)} ${shellQuoteRemotePath(root.cwd)} ${shellQuote(input)}`, { timeoutMs });
    let out: { ok?: T; no?: string };
    try { out = JSON.parse(res.stdout.trim().split('\n').at(-1)!); } catch {
      throw new Refusal(502, root.remote_host_id ? '没有完成，请检查 SSH 连接，以及那台机器上有没有 Python 3' : '没有完成，请检查本机有没有 Python 3');
    }
    if (out.no) throw new Refusal(...(REFUSALS[out.no] ?? REFUSALS.failed));
    return out.ok!;
  }

  function list(root: Place): Promise<Listing> {
    for (const [key, x] of listings) if (Date.now() - x.at > LISTING_TTL_MS) listings.delete(key);
    const key = keyOf(root);
    const known = listings.get(key);
    if (known) return known.found;
    const found = run<Listing>(root, { op: 'list', limit: MAX_LISTED }, 45_000)
      .then((x) => ({ ...x, items: x.items.filter((file) => isSafeRelativePath(file) && !file.includes('\\')) }));
    const entry = { at: Date.now(), found };
    listings.set(key, entry);
    found.catch(() => { if (listings.get(key) === entry) listings.delete(key); });
    return found;
  }

  for (const scope of ['projects', 'sessions'] as const) {
    const workspace = (id: string): Place => {
      const session = scope === 'sessions' ? ctx.db.getSession(id) : null;
      const root = scope === 'projects' ? ctx.db.getProject(id) : session && ctx.withWorkRoot(session);
      if (!root) throw new Refusal(404, '工作区不存在');
      return root;
    };
    const answer = async <T>(reply: { code(status: number): { send(body: object): unknown } }, work: () => Promise<T>) => {
      try { return await work(); } catch (err) {
        return reply.code(err instanceof Refusal ? err.status : 500).send({ error: err instanceof Refusal ? err.message : '操作失败，请重试' });
      }
    };

    app.post<Scoped & { Body: { op?: unknown; path?: unknown; to?: unknown; directory?: unknown } | null }>(`/api/${scope}/:id/files`, (req, reply) => answer(reply, async () => {
      const root = workspace(req.params.id);
      const { op, path: file, to, directory } = req.body ?? {};
      let request: object;
      // A big folder takes its time to copy, also on its way to the trash of another disk.
      let timeoutMs = 20_000;
      switch (op) {
        case 'create': request = { op, path: checkPath(file), directory: directory === true }; break;
        case 'rename': request = { op, path: checkPath(file), to: checkPath(to) }; break;
        case 'duplicate': request = { op, path: checkPath(file), word: '副本' }; timeoutMs = 600_000; break;
        case 'trash': request = { op, path: checkPath(file) }; timeoutMs = 600_000; break;
        default: throw new Refusal(400, '不支持这个操作');
      }
      try { return { path: await run<string>(root, request, timeoutMs) }; } finally { listings.delete(keyOf(root)); }
    }));

    app.get<Scoped & { Querystring: { q?: unknown } }>(`/api/${scope}/:id/file-search`, (req, reply) => answer(reply, async (): Promise<Listing> => {
      const root = workspace(req.params.id);
      const query = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase().slice(0, 200) : '';
      if (!query) return { items: [], truncated: false };
      const { items, truncated } = await list(root);
      const hits = items.flatMap((file) => { const rank = matchRank(file, query); return rank === null ? [] : [{ file, rank }]; })
        .sort((a, b) => a.rank - b.rank || a.file.length - b.file.length || (a.file < b.file ? -1 : 1));
      return { items: hits.slice(0, MAX_FOUND).map((x) => x.file), truncated: truncated || hits.length > MAX_FOUND };
    }));

    app.post<Scoped & { Body: { path?: unknown; app?: unknown } | null }>(`/api/${scope}/:id/reveal`, (req, reply) => answer(reply, async () => {
      const root = workspace(req.params.id);
      const file = checkPath(req.body?.path);
      const target = req.body?.app ?? 'finder';
      if (typeof target !== 'string' || !Object.hasOwn(APPS, target)) throw new Refusal(400, '不支持用这个应用打开');
      if (root.remote_host_id) throw new Refusal(409, '文件在另一台机器上，不能在这里打开');
      if (!/^(::1|(::ffff:)?127(\.\d+){3})$/.test(req.ip) || req.headers['x-forwarded-for'] !== undefined) {
        throw new Refusal(409, '只能在运行 Saidone 的那台电脑上打开');
      }
      if (process.platform !== 'darwin') throw new Refusal(409, '只有 macOS 支持这样打开');
      let full: string;
      try {
        full = await fs.promises.realpath(root.cwd);
        for (const part of file.split('/')) {
          full = path.join(full, part);
          if ((await fs.promises.lstat(full)).isSymbolicLink()) throw new Refusal(...REFUSALS.parent);
        }
      } catch (err) { throw err instanceof Refusal ? err : new Refusal(...REFUSALS.gone); }
      try {
        await promisify(execFile)('open', [...APPS[target as keyof typeof APPS], full], { timeout: 15_000 });
      } catch {
        throw new Refusal(409, target === 'finder' ? '访达没有打开' : `没有打开，请检查有没有装 ${target === 'vscode' ? 'VS Code' : 'Cursor'}`);
      }
      return { path: file };
    }));
  }
}
