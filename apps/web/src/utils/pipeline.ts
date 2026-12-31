import type { BlockKind, PipelineBlock } from '@relay/shared';

export type Column = 'lane' | 'train';

/** What may stand in each column, in the order it normally runs. */
export const COLUMN_KINDS: Record<Column, BlockKind[]> = {
  lane: ['prepare', 'develop', 'check', 'review', 'custom', 'open_pr', 'merge'],
  train: ['check', 'review', 'custom', 'confirm', 'merge', 'release'],
};
const REPEATS = new Set<BlockKind>(['check', 'review', 'custom']);

export const canAdd = (column: Column, blocks: PipelineBlock[], kind: BlockKind) =>
  COLUMN_KINDS[column].includes(kind) && (REPEATS.has(kind) || !blocks.some(b => b.kind === kind));

export function newBlock(kind: BlockKind): PipelineBlock {
  return {
    kind, on: true,
    ...(kind === 'develop' ? { agent: 'same' as const } : {}),
    ...(kind === 'review' ? { agent: 'codex' as const } : {}),
    ...(kind === 'custom' ? { id: Math.random().toString(36).slice(2, 10), name: '', onFail: 'stop' as const } : {}),
    ...(kind === 'check' || kind === 'review' || kind === 'merge' ? { onFail: 'fix_once' as const } : {}),
  };
}

/** Puts a new block where it normally belongs, so that adding one does not break the order. */
export function addBlock(column: Column, blocks: PipelineBlock[], kind: BlockKind): PipelineBlock[] {
  const rank = (k: BlockKind) => COLUMN_KINDS[column].indexOf(k);
  const after = blocks.map(b => rank(b.kind) <= rank(kind)).lastIndexOf(true);
  return [...blocks.slice(0, after + 1), newBlock(kind), ...blocks.slice(after + 1)];
}

export function moveBlock<T>(blocks: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= blocks.length || to >= blocks.length) return blocks;
  const next = [...blocks];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}
