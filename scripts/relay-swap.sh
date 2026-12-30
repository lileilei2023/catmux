#!/bin/zsh -l
# Move the running Relay to another commit of this checkout, or back if it does
# not come up. launchd owns the daemon, so files go in first and launchd restarts it.
#
#   relay-swap.sh <commit> [--now]
#
# <commit> must be fetched already and ahead of what is checked out. Its build is
# expected in .relay-data/next: apps/server/dist, apps/web/dist, packages/shared/dist.
# Chats live in tmux and survive this; without --now it still waits for a quiet
# moment, for chats on machines that have no tmux.
ROOT=${0:A:h:h}
LIVE=${LIVE:-$ROOT}; NEXT=${NEXT:-$LIVE/.relay-data/next}; LABEL=${LABEL:-com.catmux.relay}; PORT=${PORT:-48740}
DB=$LIVE/.relay-data/relay.sqlite; URL=http://127.0.0.1:$PORT; DISTS=(apps/server/dist apps/web/dist packages/shared/dist)
BK=$LIVE/.relay-data/deploy-$(date +%Y%m%d%H%M%S); QUIET=${QUIET:-9}
say() { print -r -- "$(date '+%F %T') $*"; }
stop() { say "ABORT: $*, nothing changed"; exit 1; }
pid() { lsof -tnP -iTCP:$PORT -sTCP:LISTEN; }
g() { git -C $LIVE "$@"; }
asset() { grep -o 'assets/index-[^"]*\.js' $1/apps/web/dist/index.html; }
restart() {
  local old=$(pid) i now
  launchctl kickstart -k gui/$(id -u)/$LABEL &
  for i in {1..40}; do
    now=$(pid)
    [[ -n $now && $now != $old ]] && curl -fsS -m 3 $URL/api/health 2>/dev/null | grep -q '"ok":true' && return 0
    (( i == 15 )) && [[ -n $old ]] && kill -0 $old 2>/dev/null && kill -9 $old
    sleep 1
  done
  return 1
}
REV=$(g rev-parse --verify --quiet "$1^{commit}") || stop "commit not found: $1"
OLD=$(g rev-parse HEAD)
g merge-base --is-ancestor $OLD $REV || stop "$1 is not ahead of what is running"
for d in $DISTS; do [[ -d $NEXT/$d ]] || stop "no build in $NEXT/$d"; done
if [[ $2 != --now ]]; then
  say "waiting for quiet chats"; quiet=0; last=
  for i in {1..2160}; do
    # An older build can call a chat idle while its subagents work; its record tells.
    now=$(sqlite3 -readonly -cmd '.timeout 3000' $DB "select (select count(*) from sessions where status in ('running','needs_you') and archived=0), (select max(id) from events)" 2>/dev/null)
    [[ $now == 0\|* && $now == $last ]] && quiet=$((quiet+1)) || quiet=0
    last=$now; (( quiet >= QUIET )) && break; sleep 5
  done
  (( quiet >= QUIET )) || stop "chats never went quiet"
fi
[[ -z $(g status --porcelain) && $(g rev-parse HEAD) == $OLD ]] || stop "the checkout has changes of its own"
mkdir -p $BK && chmod 700 $BK && sqlite3 $DB ".backup $BK/relay.sqlite" && (cd $LIVE && tar czf $BK/dist.tgz $DISTS) || stop "backup failed"
print $OLD > $BK/commit
say "switching ${OLD[1,7]} -> ${REV[1,7]} (old pid $(pid)), backup $BK"
g merge -q --ff-only $REV || stop "could not move the checkout"
for d in $DISTS; do rsync -a $NEXT/$d/ $LIVE/$d/; done
if restart && curl -fsS $URL/ | grep -q "$(asset $NEXT)"; then
  say "DEPLOYED ${REV[1,7]}, pid $(pid)"
  ls -d $LIVE/.relay-data/deploy-*(N/On) | tail -n +6 | while read d; do rm -rf $d; done
  exit 0
fi
say "new build unhealthy, going back"
# New tables and columns stay; the older build does not mind them.
g reset -q --keep $OLD; (cd $LIVE && tar xzf $BK/dist.tgz)
restart && say "ROLLED BACK to ${OLD[1,7]}, pid $(pid)" || say "ROLLBACK UNHEALTHY, see catmux-relay.log"
exit 1
