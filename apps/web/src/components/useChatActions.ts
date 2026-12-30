import type { Session } from '@relay/shared';
import { useRelay } from '../store/RelayContext';

/** A lane's own worktree. Anywhere else, unsaved edits may be the user's and are never offered for removal. */
export const inLaneWorktree = (session: Session) => session.cwd.includes('/.relay/worktrees/');

/** Asks, takes the chat back, and puts the withdrawn message into the composer. */
export function useRollback() {
  const { openPromptDialog, rollbackSession, insertIntoComposer } = useRelay();
  return (session: Session, to: { to_event_id: number } | { steps: number }, title: string, description: string) => openPromptDialog({
    mode: 'confirm',
    title,
    description,
    checkboxLabel: inLaneWorktree(session) ? '同时丢掉这条 lane 里还没提交的代码改动' : undefined,
    checkboxDefault: false,
    confirmLabel: '撤回',
    danger: true,
    onConfirm: async (_value, revert) => {
      const res = await rollbackSession(session.id, { ...to, revert_git: inLaneWorktree(session) && revert });
      if (res?.restoredPrompt) insertIntoComposer(res.restoredPrompt, 'replace');
    },
  });
}

/** Branches a chat; asks first when its cached context is gone and the copy would pay for all of it. */
export function useFork() {
  const { openPromptDialog, forkSession } = useRelay();
  return async (sessionId: string, fromEventId?: number) => {
    const from = fromEventId === undefined ? {} : { from_event_id: fromEventId };
    const res = await forkSession(sessionId, from);
    if (res?.cacheExpiredWarning) openPromptDialog({
      mode: 'confirm',
      title: '缓存已经过期',
      description: '现在分叉要重新读入整段上下文，会多花 token。还要分叉吗？',
      confirmLabel: '分叉',
      onConfirm: async () => { await forkSession(sessionId, { ...from, confirmColdFork: true }); },
    });
  };
}
