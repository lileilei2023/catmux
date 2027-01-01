// `~/.relay/bin/relay-items`: how a chat that Relay did not start (Codex
// Desktop, Orca, a plain terminal) records its requirements. Any agent that can
// run a shell command can use it. It asks Relay directly; from a sandbox without
// network it leaves a note in the folder it works in, which Relay collects.
//
//   <folder>/.relay/inbox/<sum>.txt    the note, the same text as the request
//   <folder>/.relay/inbox/<sum>.reply  Relay's answer, "ok" or "no" on the first line

import { shellQuote } from './remote/ssh-control.js';

export const NOTE_HEAD = 'relay-items 1';
const COMMAND = '~/.relay/bin/relay-items';
const START = '<!-- relay-items:start -->';
const END = '<!-- relay-items:end -->';

/** For the project's AGENTS.md, which Codex and Antigravity read; Claude gets it through CLAUDE.md. */
export const PROJECT_NOTE = `${START}
## 需求登记（Saidone）

这个项目的需求记在 Saidone 的需求池里。这个对话里出现过 \`<relay-flow>\` 说明，或消息是 Saidone 发来的（写着工作树和需求编号），就按那里说的做，忽略本节。

其他情况下，用户要你动手改代码时，先把提到的每项需求都拆出来登记，再开始做。只是提问、分析或闲聊不用登记。

\`\`\`sh
${COMMAND} plan --doing <<'EOF'
{"items":[{"title":"需求标题","accept":["可检查的验收标准"]}]}
EOF
\`\`\`

- 接下来由你做，就带 \`--doing\`；用户只是让你记下来，就去掉它，需求会留在需求池里等人开始。
- 命令会打印每项需求的编号。做完并验证过，用编号回报；做不了的写 \`"status":"blocked"\`，在 verify 里说明卡在哪：

\`\`\`sh
${COMMAND} report <<'EOF'
{"items":[{"id":12,"status":"done","verify":"运行了什么、结果如何"}]}
EOF
\`\`\`

- 同一条需求重复登记只会记一次。命令不存在或没有成功，就告诉用户没有登记上，然后照常做。
${END}`;

export const ITEMS_SH = `#!/bin/sh
# Installed by Saidone, and replaced by it. Records the requirements of a chat in Saidone's pool.
usage() {
  cat <<'RELAY_USAGE'
用法（JSON 从标准输入读）：
  relay-items plan [--doing]   登记需求：{"items":[{"title":"标题","accept":["验收标准"]}]}
                               --doing 表示由当前对话来做；不带就留在需求池里
  relay-items report           回报结果：{"items":[{"id":12,"status":"done","verify":"怎么验证的"}]}
  relay-items init             把使用说明写进当前项目的 AGENTS.md，并让 CLAUDE.md 引用它
RELAY_USAGE
}
R=$(cd "$(dirname "$0")/.." && pwd) || exit 1
HERE=$(pwd -P)
TOP=$(git rev-parse --show-toplevel 2>/dev/null) || TOP=$HERE

if [ "$1" = init ]; then
  F="$TOP/AGENTS.md"; C="$TOP/CLAUDE.md"
  [ -e "$F" ] || : > "$F" || exit 1
  { awk -v s='${START}' -v e='${END}' '$0 == s { skip = 1 } !skip { print } $0 == e { skip = 0 }' "$F" | awk '{ line[NR] = $0 } NF { last = NR } END { for (i = 1; i <= last; i++) print line[i]; if (last) print "" }'
    cat <<'RELAY_NOTE'
${PROJECT_NOTE}
RELAY_NOTE
  } > "$F.relay.$$" && cat "$F.relay.$$" > "$F" && rm -f "$F.relay.$$" || exit 1
  echo "已写入 $F"
  if [ "$C" -ef "$F" ] || grep -q '^@\\(\\./\\)\\{0,1\\}AGENTS\\.md' "$C" 2>/dev/null; then :
  else { [ ! -s "$C" ] || echo; echo '@AGENTS.md'; } >> "$C" && echo "已让 $C 引用 AGENTS.md（Claude 从这里读）"; fi
  exit 0
fi

KIND=$1; DOING=
case "$KIND" in plan|report) shift ;; -h|--help|help) usage; exit 0 ;; *) usage >&2; exit 2 ;; esac
for a in "$@"; do case "$a" in --doing) DOING=' doing' ;; *) usage >&2; exit 2 ;; esac; done
[ ! -t 0 ] || { usage >&2; exit 2; }
G=$(git rev-parse --git-common-dir 2>/dev/null) && G=$(cd "$G" 2>/dev/null && pwd -P) || G=
MAIN=$TOP; case "$G" in */.git) MAIN=$(dirname "$G") ;; esac
NOTE=$(printf '%s\\n' '${NOTE_HEAD}' "kind $KIND$DOING" "dir $HERE" "dir $TOP" "dir $MAIN" "chat $CODEX_THREAD_ID" "chat $CLAUDE_CODE_SESSION_ID" ''; cat)

for D in "$R"/hooks/*/; do
  U=$(cat "$D/url" 2>/dev/null); [ -n "$U" ] || continue
  A=$(printf '%s' "$NOTE" | curl --noproxy '*' --connect-timeout 2 -m 10 -sS -H 'Content-Type: text/plain; charset=utf-8' -H "@$D/header" \\
    -H "X-Relay-Host: $(cat "$D/host" 2>/dev/null)" --data-binary @- -w '\\n%{http_code}' "\${U%/claude}/items" 2>/dev/null) || continue
  S=$(printf '%s' "$A" | tail -n 1); A=$(printf '%s' "$A" | sed '$d')
  case "$S" in
    200) printf '%s\\n' "$A"; exit 0 ;;
    400) printf '%s\\n' "$A" >&2; exit 1 ;;
  esac
done

# No Saidone answered for this project: a sandbox may be in the way, or Saidone is away.
I="$TOP/.relay/inbox"; N=$(printf '%s' "$NOTE" | cksum | tr -s ' \\t' '-'); N="\${N%-}"
{ mkdir -p "$I" && echo '*' > "$I/.gitignore" && rm -f "$I/$N.reply" && printf '%s' "$NOTE" > "$I/$N.tmp" && mv "$I/$N.tmp" "$I/$N.txt"; } 2>/dev/null || {
  echo '没有登记上：连不上 Saidone，当前目录也写不了。请把这件事告诉用户。' >&2; exit 1; }
W=0
while [ "$W" -lt "\${RELAY_ITEMS_WAIT:-30}" ]; do
  if [ -f "$I/$N.reply" ]; then
    OK=$(head -n 1 "$I/$N.reply"); sed 1d "$I/$N.reply"; rm -f "$I/$N.reply"
    [ "$OK" = ok ]; exit $?
  fi
  sleep 1; W=$((W + 1))
done
echo "还没有登记：Saidone 现在没有回应，需求先存在 $I/$N.txt，它连上后会自动登记。如果这个项目还没有加到 Saidone 里，要先加上。" >&2
exit 3
`;

export interface IntakeNote {
  kind: 'plan' | 'report';
  /** The chat builds them itself. */
  doing: boolean;
  /** Folder it was called in, its checkout, and the repository's main folder. */
  dirs: string[];
  /** Ids the agents give their chats. */
  chats: string[];
  body: string;
}

export function parseNote(text: string): IntakeNote | null {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const gap = lines.indexOf('');
  if (lines[0] !== NOTE_HEAD || gap < 0) return null;
  const all = (key: string) => [...new Set(lines.slice(1, gap).filter((x) => x.startsWith(`${key} `)).map((x) => x.slice(key.length + 1).trim()).filter(Boolean))];
  const [kind, doing] = (all('kind')[0] ?? '').split(' ');
  if (kind !== 'plan' && kind !== 'report') return null;
  // Some pass on the fence of the code block as well.
  const body = lines.slice(gap + 1).join('\n').trim().replace(/^```[^\n]*\n/, '').replace(/\n```$/, '');
  return { kind, doing: doing === 'doing', dirs: all('dir'), chats: all('chat'), body };
}

/**
 * Prints the notes that wait in the projects' folders and in their worktrees. Reads "<project id>\t<folder>"
 * lines. A note that is part of the repository was not left by a chat here.
 */
export const COLLECT_SH = `while IFS='	' read -r id p; do
  case "$p" in '~/'*) p="$HOME/\${p#??}" ;; esac
  [ -d "$p" ] || continue
  { printf '%s\\n' "$p"; git -C "$p" worktree list --porcelain 2>/dev/null | sed -n 's/^worktree //p'; } | sort -u | while IFS= read -r d; do
    for f in "$d/.relay/inbox/"*.txt; do
      [ -f "$f" ] && [ ! -L "$f" ] || continue
      git -C "$d" ls-files --error-unmatch "$f" >/dev/null 2>&1 && continue
      printf '@note %s\\t%s\\t' "$id" "$f"; head -c 200000 "$f" | base64 | tr -d '\\n'; echo
    done
  done
done
echo @done`;

export function parseCollected(stdout: string): Array<{ projectId: string; file: string; text: string }> {
  const seen = new Set<string>();
  return stdout.split('\n').flatMap((line) => {
    const [, projectId, file, data] = /^@note ([^\t]*)\t([^\t]*)\t(\S*)$/.exec(line) ?? [];
    if (!projectId || !file || seen.has(file)) return [];
    seen.add(file);
    return [{ projectId, file, text: Buffer.from(data ?? '', 'base64').toString('utf8') }];
  });
}

/** Answers a note (stdin) and takes it away. */
export const replyScript = (file: string): string => {
  const base = shellQuote(file.replace(/\.txt$/, ''));
  return `B=${base}; cat > "$B.answer" && mv "$B.answer" "$B.reply" && rm -f "$B.txt"`;
};
