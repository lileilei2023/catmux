import type { StrayMessage } from '@relay/shared';

/** A message for the chat that a subagent got, and where its part of the subagent's log ends. */
export interface StrayPart extends StrayMessage {
  /** Where the next such message starts in the same transcript; the part ends there. */
  until: number | null;
}

interface Sent { id: number; text: string; created_at: number }

const squeeze = (text: string) => text.replace(/\s+/g, '');
/** Claude Code may take a message in long after it was sent: while the subagent works, it waits. */
const LATE_MS = 6 * 60 * 60_000;
const EARLY_MS = 2 * 60_000;
const HEAD = 60;

/**
 * Which messages of the chat went to a subagent. Claude Code keeps what was
 * typed, and Relay may have added lines (the attachment list), so the start of
 * the text decides, and the time: never before it was sent, and of the same
 * text sent twice, the one sent last before the subagent got it.
 */
export function matchStrays(sent: Sent[], strays: StrayMessage[]): Map<number, StrayPart> {
  const parts: StrayPart[] = strays.map((s, i) => ({
    ...s, until: strays.slice(i + 1).find(n => n.runId === s.runId && n.offset > s.offset)?.offset ?? null,
  }));
  const found = new Map<number, StrayPart>();
  const taken = new Set<number>();
  for (const part of [...parts].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))) {
    const got = squeeze(part.text);
    const match = sent
      .filter(m => !taken.has(m.id))
      .filter(m => part.at === null || (part.at >= m.created_at - EARLY_MS && part.at <= m.created_at + LATE_MS))
      .filter(m => {
        const mine = squeeze(m.text);
        if (!mine || !got) return false;
        return got.startsWith(mine.slice(0, HEAD)) || mine.startsWith(got.slice(0, HEAD));
      })
      .sort((a, b) => b.created_at - a.created_at)[0];
    if (!match) continue;
    taken.add(match.id);
    found.set(match.id, part);
  }
  return found;
}
