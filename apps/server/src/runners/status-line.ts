// Claude Code hands its status line command a JSON with the plan's limits and
// the size of the context window. Relay starts Claude with a command of its own
// that keeps those numbers and then runs the user's, so nothing changes on
// screen and no settings file is touched. It costs no tokens.
//
//   ~/.relay/status-line.sh           what Claude runs, several times per answer
//   ~/.relay/status/<session>.json    the newest numbers of one Claude session

import { execFile } from 'node:child_process';

/** Claude merges this object with the user's, whose padding and refresh interval stay in effect. */
const STATUS_LINE = {
  type: 'command',
  command: 'if [ -f "$HOME/.relay/status-line.sh" ]; then sh "$HOME/.relay/status-line.sh"; fi',
};

/** Adds the status line to what is passed as `claude --settings`; Claude takes that option only once. */
export function withStatusLine<T extends object>(settings: T): T & { statusLine: typeof STATUS_LINE } {
  return { ...settings, statusLine: STATUS_LINE };
}

// Executors have no JSON tool in common, but all have awk. Reads one document
// into v[".path.to.key"], strings still escaped. It goes line by line, which no
// JSON string can cross, because large settings are slow to cut from one string.
const JSON_AWK = `
function ws() { while (s ~ /^[ \\t\\r]*$/ && (getline s) > 0); sub(/^[ \\t\\r]+/, "", s) }
function str(  r) {
  if (!match(s, /^"([^"\\\\]|\\\\.)*"/)) exit 1
  r = substr(s, 2, RLENGTH - 2); s = substr(s, RLENGTH + 1); return r
}
function val(p,  c, k, i) {
  ws(); c = substr(s, 1, 1)
  if (c == "{" || c == "[") {
    s = substr(s, 2); ws()
    if (substr(s, 1, 1) ~ /[]}]/) { s = substr(s, 2); return }
    for (i = 0; ; i++) {
      k = i
      if (c == "{") { ws(); k = str(); ws(); s = substr(s, 2) }
      val(p "." k); ws(); k = substr(s, 1, 1); s = substr(s, 2)
      if (k != ",") return
    }
  }
  if (c == "\\"") { v[p] = str(); return }
  if (!match(s, /^[-+.0-9A-Za-z]+/)) exit 1
  v[p] = substr(s, 1, RLENGTH); s = substr(s, RLENGTH + 1)
}
function hex(x,  i, n) { for (i = 1; i <= 4; i++) n = n * 16 + index("0123456789abcdef", tolower(substr(x, i, 1))) - 1; return n }
function text(x,  r, c, n) {
  while (match(x, /\\\\./)) {
    r = r substr(x, 1, RSTART - 1); c = substr(x, RSTART + 1, 1); x = substr(x, RSTART + 2)
    if (c == "u") {
      n = hex(x); x = substr(x, 5)
      if (n >= 55296 && n < 56320 && substr(x, 1, 2) == "\\\\u") { n = 65536 + (n - 55296) * 1024 + hex(substr(x, 3)) - 56320; x = substr(x, 7) }
      if (n < 128) c = sprintf("%c", n)
      else if (n < 2048) c = sprintf("%c%c", 192 + int(n / 64), 128 + n % 64)
      else if (n < 65536) c = sprintf("%c%c%c", 224 + int(n / 4096), 128 + int(n / 64) % 64, 128 + n % 64)
      else c = sprintf("%c%c%c%c", 240 + int(n / 262144), 128 + int(n / 4096) % 64, 128 + int(n / 64) % 64, 128 + n % 64)
    } else if (c == "n") c = "\\n"; else if (c == "t") c = "\\t"; else if (c == "r") c = "\\r"
    else if (c == "b") c = "\\b"; else if (c == "f") c = "\\f"
    r = r c
  }
  return r x
}`;

/** First line the file name, second line what goes into the file. */
const KEEP_AWK = `
function num(p) { return v[p] ~ /^[0-9][0-9.]*$/ ? v[p] : "" }
function window(name,  u, r, e) {
  u = num(".rate_limits." name ".used_percentage"); r = num(".rate_limits." name ".resets_at")
  if (u == "" || r == "") return
  e = "\\"" name "\\":{\\"used_percentage\\":" u ",\\"resets_at\\":" r "}"
  if (!index(old, e)) since = now
  limits = limits (limits == "" ? "" : ",") e
}
BEGIN {
  val(""); id = v[".session_id"]; u = ".context_window.current_usage."
  if (id !~ /^[0-9A-Za-z-]+$/) exit 1
  # A session that sits idle repeats old limits. They keep the time they were first seen at.
  since = now
  if ((getline old < (dir "/" id ".json")) > 0 && match(old, /"limits_at":[0-9]+/)) since = substr(old, RSTART + 12, RLENGTH - 12)
  window("five_hour"); window("seven_day")
  if (limits == "" && match(old, /"rate_limits":[{].*[}][}]/)) limits = substr(old, RSTART + 15, RLENGTH - 17)
  out = "{\\"at\\":" now
  if (v[".model.id"] ~ /^[^"\\\\]+$/) out = out ",\\"model\\":\\"" v[".model.id"] "\\""
  if (num(".context_window.context_window_size") > 0) out = out ",\\"context_window\\":" num(".context_window.context_window_size")
  tokens = num(u "input_tokens") + num(u "cache_creation_input_tokens") + num(u "cache_read_input_tokens")
  if (tokens > 0) out = out ",\\"context_tokens\\":" tokens
  if (num(".context_window.used_percentage") > 0) out = out ",\\"context_used\\":" num(".context_window.used_percentage")
  print id; print out ",\\"limits_at\\":" since ",\\"rate_limits\\":{" limits "}}"
}`;

// Names nobody exports: assigning to an exported variable would reach the user's command.
const SCRIPT = `# Written by Saidone. Keeps Claude's limits, then runs the user's own status line.
relay_in=$(cat; printf .); relay_in=\${relay_in%.}
relay_json='${JSON_AWK}'
(
  umask 077; D="$HOME/.relay/status"
  O=$(printf %s "$relay_in" | LC_ALL=C awk -v now="$(date +%s)" -v dir="$D" "$relay_json"'${KEEP_AWK}') || exit
  I=\${O%%[!0-9A-Za-z-]*}
  printf '%s\\n' "\${O#"$I"?}" > "$D/.$I.$$" && mv -f "$D/.$I.$$" "$D/$I.json"
) </dev/null >/dev/null 2>&1 &
for relay_file in "\${CLAUDE_PROJECT_DIR:-$PWD}/.claude/settings.local.json" "\${CLAUDE_PROJECT_DIR:-$PWD}/.claude/settings.json" "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"; do
  [ -f "$relay_file" ] || continue
  relay_cmd=$(LC_ALL=C awk "$relay_json"'
BEGIN { val(""); printf "%s", text(v[".statusLine.command"]) }' "$relay_file" 2>/dev/null)
  [ -n "$relay_cmd" ] || continue
  printf %s "$relay_in" 2>/dev/null | /bin/sh -c "$relay_cmd"
  exit
done
exit 0
`;

/** Shell script that puts the files in place on an executor. Safe to repeat while Claude runs. */
export const STATUS_LINE_INSTALL = `umask 077; D="$HOME/.relay"
mkdir -p "$D/status" && chmod 700 "$D" && cat > "$D/.status-line.$$" <<'RELAY_STATUS_LINE' && mv -f "$D/.status-line.$$" "$D/status-line.sh"
${SCRIPT}RELAY_STATUS_LINE
find "$D/status" -type f -mtime +30 -exec rm -f {} +`;

/** The same on this machine. Never fails; without the file Claude shows no status line. */
export function installStatusLine(env?: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve) => {
    execFile('/bin/sh', ['-c', STATUS_LINE_INSTALL], { timeout: 5_000, env: { ...process.env, ...env } }, () => resolve());
  });
}
