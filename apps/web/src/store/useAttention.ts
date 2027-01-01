import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { NeedsYouItem, Session, Train } from '@relay/shared';
import { contextTokens, dueCacheReminders, hasNews } from '../utils/attention';
import { departs, needScope, needTrain } from '../utils/home';
import { formatWan } from '../utils/format';

const SEEN_KEY = 'relay_session_seen';

interface Seen { since: number; at: Record<string, number> }

function readSeen(): Seen {
  try {
    const saved = JSON.parse(window.localStorage.getItem(SEEN_KEY) ?? 'null') as Seen | null;
    if (saved && typeof saved.since === 'number' && saved.at) return saved;
  } catch { /* start over */ }
  return { since: Date.now(), at: {} };
}

/** Which chats have news, and when to call the user back with a desktop notification. */
export function useAttention({ sessions, needsYou, activeSessionId, openSession, openHome, openTrain, showToast, once }: {
  sessions: Session[];
  needsYou: NeedsYouItem[];
  /** The chat on screen, if one is. */
  activeSessionId: string | null;
  openSession: (id: string) => void;
  openHome: () => void;
  openTrain: (id: string) => void;
  showToast: (text: string) => void;
  once: (key: string) => boolean;
}) {
  const [seen, setSeen] = useState(readSeen);
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);

  const active = sessions.find(s => s.id === activeSessionId);
  const activeAt = active?.last_active_at ?? 0;
  useEffect(() => {
    if (!visible || !active) return;
    setSeen(prev => (prev.at[active.id] ?? 0) >= activeAt && active.id in prev.at ? prev
      : { ...prev, at: { ...prev.at, [active.id]: Math.max(activeAt, Date.now()) } });
  }, [visible, active?.id, activeAt]);
  useEffect(() => {
    try { window.localStorage.setItem(SEEN_KEY, JSON.stringify(seen)); } catch { /* only marks are lost */ }
  }, [seen]);

  const news = useMemo(
    () => new Set(sessions.filter(s => !(visible && s.id === activeSessionId) && hasNews(s, seen.at, seen.since)).map(s => s.id)),
    [sessions, seen, visible, activeSessionId],
  );

  const notify = useCallback((key: string, title: string, body: string, open: () => void) => {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const n = new Notification(title, { body, tag: key });
    n.onclick = () => { window.focus(); open(); n.close(); };
  }, []);

  const latest = useRef({ sessions, needsYou, openSession, openHome, openTrain });
  latest.current = { sessions, needsYou, openSession, openHome, openTrain };

  // What is already waiting when the page opens is on screen; it needs no announcement.
  const primed = useRef(false);
  useEffect(() => {
    if (primed.current || !sessions.length) return;
    primed.current = true;
    for (const need of needsYou) if (need.status === 'pending') once('need:' + need.id);
  }, [sessions, needsYou, once]);

  const announce = useCallback((need: NeedsYouItem) => {
    if (!once('need:' + need.id)) return;
    const { sessions: list, openSession: toSession, openHome: toHome, openTrain: toTrain } = latest.current;
    const trainId = needScope(need) === 'train' ? needTrain(need) : null;
    const inChat = needScope(need) === 'chat' && list.some(s => s.id === need.session_id);
    const title = need.kind === 'blocked' && !departs(need) && !['batch_ready', 'pool_tidy', 'tidy_ready', 'pipeline_ready'].includes(String(need.payload.reason)) ? '卡住了' : '需要你';
    showToast(`${title}：${need.title}`);
    notify('need:' + need.id, `Saidone · ${title}`, need.title, () => (inChat ? toSession(need.session_id) : trainId ? toTrain(trainId) : toHome()));
  }, [notify, once, showToast]);

  const trainChanged = useCallback((train: Train) => {
    // A release that failed or got lost asks for the user, so only the good end is told here.
    const open = () => latest.current.openTrain(train.id);
    if (train.released_at) {
      if (Date.now() - train.released_at > 10 * 60_000 || !once(`released:${train.id}:${train.released_at}`)) return;
      showToast(`已发布：${train.name}`);
      notify('train:' + train.id, 'Saidone · 发布完成', train.name, open);
    } else if (train.merged_sha && Date.now() - train.updated_at < 10 * 60_000 && once(`merged:${train.id}`)) {
      // A pipeline without a confirmation gets here unasked.
      showToast(`已合进 ${train.base_branch}：${train.name}`);
      notify('train:' + train.id, `Saidone · 已合进 ${train.base_branch}`, train.name, open);
    }
  }, [notify, once, showToast]);

  useEffect(() => {
    const check = () => {
      const { sessions: list, needsYou: needs, openSession: toSession } = latest.current;
      for (const { key, session, minutes } of dueCacheReminders(list, needs, Date.now())) {
        if (!once(key)) continue;
        const size = contextTokens(session);
        const text = `「${session.title}」在等你。${minutes} 分钟后缓存过期，再回复要重新读入${size ? `约 ${formatWan(size)} token 的` : ''}上下文，会多花 token。`;
        showToast(text);
        notify(key, 'Saidone · 趁缓存还在，回复一下', text, () => toSession(session.id));
      }
    };
    const timer = window.setInterval(check, 30_000);
    return () => window.clearInterval(timer);
  }, [notify, once, showToast]);

  return { news, announce, trainChanged };
}
