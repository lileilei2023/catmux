// Lane chats sit under the chat they were sent out from, like pages under a page.

export interface Nestable {
  id: string;
  project_id: string;
  origin_session_id?: string | null;
}

interface Beside extends Nestable { side?: boolean; archived?: boolean }

/** The chat whose tabs this one is shown in: itself, or the one it was opened next to. */
export function rootOf<T extends Beside>(list: readonly T[], chat: T): T {
  if (!chat.side || !chat.origin_session_id) return chat;
  const root = list.find((x) => x.id === chat.origin_session_id);
  return root && !root.side && root.project_id === chat.project_id && Boolean(root.archived) === Boolean(chat.archived) ? root : chat;
}

/** The chats opened next to this one, oldest first. */
export const sidesOf = <T extends Beside & { created_at: number }>(list: readonly T[], root: T): T[] =>
  list.filter((x) => x.id !== root.id && x.origin_session_id === root.id && rootOf(list, x).id === root.id).sort((a, b) => a.created_at - b.created_at);

/** Why `id` cannot be put under `origin`, in words for people; null when it can. null for `origin` means back to the top. */
export function originProblem(list: readonly Nestable[], id: string, origin: string | null): string | null {
  if (origin === null) return null;
  const byId = new Map(list.map((x) => [x.id, x]));
  const self = byId.get(id);
  const target = byId.get(origin);
  if (!self) return '对话不存在';
  if (!target) return '要放到的那条对话不存在';
  if (origin === id) return '不能放在自己下面';
  if (target.project_id !== self.project_id) return '只能放在同一个项目的对话下面';
  const seen = new Set<string>();
  for (let at: Nestable | undefined = target; at && !seen.has(at.id); at = byId.get(at.origin_session_id ?? '')) {
    if (at.id === id) return '不能放在它自己的子对话下面';
    seen.add(at.id);
  }
  return null;
}

/** The chats under `id`, at any depth. */
export function descendantIds(list: readonly Nestable[], id: string): Set<string> {
  const kids = new Map<string, string[]>();
  for (const x of list) if (x.origin_session_id) kids.set(x.origin_session_id, [...kids.get(x.origin_session_id) ?? [], x.id]);
  const out = new Set<string>();
  const walk = (at: string) => { for (const k of kids.get(at) ?? []) if (!out.has(k) && k !== id) { out.add(k); walk(k); } };
  walk(id);
  return out;
}
