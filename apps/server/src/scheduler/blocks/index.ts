import type { BlockKind } from '@relay/shared';
import { check, trainCheck } from './check.js';
import { custom, trainCustom } from './custom.js';
import { develop } from './develop.js';
import { boardTrain, mergeTrain } from './merge.js';
import { prepare } from './prepare.js';
import { openPullRequest } from './publish.js';
import { expressProblems } from './express.js';
import { release, releaseCommand } from './release.js';
import { review, trainReview } from './review.js';
import type { LaneBlock, TrainBlock } from './types.js';

/** Wait for a person. The card is raised once; `depart` answers it. */
const confirm: TrainBlock = async (e, { project, train }) => {
  if (e.confirmed(train)) return { do: 'next', summary: '你确认了发车' };
  const held = train.express ? expressProblems(e, project, train) : [];
  if (train.express && !held.length) return { do: 'next', summary: '按 P00 规则自动放行：检查通过，没有等你确认' };
  if (!e.cards({ trainId: train.id }).length) {
    const command = releaseCommand(e, project, train);
    const lanes = e.aboard(train);
    e.ask('confirm_departure', train.merged_sha ? `「${train.name}」已合进主干，等你确认发布` : `「${train.name}」可以发车了`, { train }, {
      detail: `${held.length ? `P00 没有自动上线：${held.join('；')}。` : ''}${lanes.length} 条 lane${command ? `，会运行：${command}` : ''}`,
    });
  }
  // The timetable has done its part; from here on it is the user's train again.
  if (train.due_at) e.setTrain(train.id, { due_at: null });
  return { do: 'wait' };
};

export const LANE_BLOCKS: Partial<Record<BlockKind, LaneBlock>> = { prepare, develop, check, review, open_pr: openPullRequest, merge: boardTrain, custom };
export const TRAIN_BLOCKS: Partial<Record<BlockKind, TrainBlock>> = { check: trainCheck, review: trainReview, confirm, merge: mergeTrain, release, custom: trainCustom };
