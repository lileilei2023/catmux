#!/bin/zsh -l
# Swap Relay to the staged build once every chat is idle. launchd owns the
# daemon and restarts it, so files go in first and launchd does the restart.
ROOT=${0:A:h:h}  # the checkout this script lives in
LIVE=${LIVE:-$ROOT}; NEXT=${NEXT:-$LIVE/.relay-data/next}; LABEL=${LABEL:-com.catmux.relay}; PORT=${PORT:-48740}
DB=$LIVE/.relay-data/relay.sqlite; URL=http://127.0.0.1:$PORT
BK=$LIVE/.relay-data/deploy-$(date +%Y%m%d%H%M%S)
say() { print -r -- "$(date '+%F %T') $*"; }
pid() { lsof -tnP -iTCP:$PORT -sTCP:LISTEN; }
srchash() { (cd $LIVE && find apps packages -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.css' -o -name '*.sql' -o -name '*.py' \) -not -path '*/node_modules/*' -not -path '*/dist*/*' | sort | xargs md5 -r | md5 -q); }
asset() { grep -o 'assets/index-[^"]*\.js' $1/apps/web/dist/index.html; }
restart() {
  local old=$(pid) i; local -a helpers; helpers=($(pgrep -P $old -f pty-helper.py))
  launchctl kickstart -k gui/$(id -u)/$LABEL &
  for i in {1..40}; do
    local now=$(pid)
    [[ -n $now && $now != $old ]] && curl -fsS -m 3 $URL/api/health 2>/dev/null | grep -q '"ok":true' && { (( ${#helpers} )) && kill $helpers 2>/dev/null; return 0; }
    (( i == 15 )) && kill -0 $old 2>/dev/null && kill -9 $old
    sleep 1
  done
  return 1
}
WANT=$(srchash); quiet=0
say "waiting for idle chats"
for i in {1..2160}; do
  n=$(sqlite3 -readonly -cmd '.timeout 3000' $DB "select count(*) from sessions where status in ('running','needs_you') and archived=0" 2>/dev/null)
  [[ $n == 0 ]] && quiet=$((quiet+1)) || quiet=0
  (( quiet >= 3 )) && break
  sleep 5
done
(( quiet >= 3 )) || { say "ABORT: chats never went idle, nothing changed"; exit 1; }
[[ $(srchash) == $WANT ]] || { say "ABORT: live source changed while waiting, nothing changed"; exit 1; }
mkdir -p $BK && chmod 700 $BK
sqlite3 $DB ".backup $BK/relay.sqlite" && (cd $LIVE && tar czf $BK/code.tgz --exclude node_modules apps packages) || { say "ABORT: backup failed, nothing changed"; exit 1; }
say "switching (old pid $(pid)), backup $BK"
rsync -a --exclude node_modules $NEXT/apps $NEXT/packages $LIVE/
if restart && curl -fsS $URL/ | grep -q "$(asset $NEXT)"; then say "DEPLOYED, pid $(pid)"; exit 0; fi
say "new build unhealthy, restoring previous code"
(cd $LIVE && tar xzf $BK/code.tgz)
restart && say "ROLLED BACK, pid $(pid)" || say "ROLLBACK UNHEALTHY, see catmux-relay.log"
exit 1
