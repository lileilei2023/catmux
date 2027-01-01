// Trains that leave by the clock. No agent and no API key is involved: what is
// done is checked, merged and released as the pipeline says. A time is taken
// before anything happens, so it can never be used twice.

import type { DepartureRun, DepartureTime, DeparturesResponse, Train } from '@relay/shared';
import { computeNextRunMs } from './cron.js';
import type { FlowEngine } from './engine.js';
import { leaveBehind } from './finish.js';
import { trainView } from './record.js';

/** Later than this counts as "Relay was not running then". */
const LATE_MS = 3 * 60_000;
const SHOWN = 12;

export function departOnTime(e: FlowEngine, now: number): void {
  for (const time of e.store.listDepartures().filter((x) => x.enabled)) {
    const due = time.next_run_at;
    if (due === null) { e.store.updateDeparture(time.id, { next_run_at: nextAfter(time, now) }); continue; }
    if (due > now) continue;
    try { send(e, time, due, now, now - due > LATE_MS && time.missed_policy === 'skip'); } catch (err) {
      if (!e.stopped) console.error(`[relay-server] departure ${time.id}:`, err);
    }
  }
}

/** The user wants it now; the timetable stays as it is. */
export const departNow = (e: FlowEngine, time: DepartureTime): void => send(e, time, Date.now(), Date.now(), false, false);

export const nextAfter = (time: Pick<DepartureTime, 'cron_expr' | 'timezone'>, now: number): number | null => computeNextRunMs(time.cron_expr, time.timezone, now);

function send(e: FlowEngine, time: DepartureTime, due: number, now: number, missed: boolean, advance = true): void {
  const log = (outcome: DepartureRun['outcome'], note: string | null, train: Train | null = null) =>
    e.store.addDepartureRun({ departure_id: time.id, project_id: time.project_id, due_at: due, at: now, outcome, train_id: train?.id ?? null, note });
  // The time is used up and the trains are marked in one step: a crash repeats neither, and a marked train goes on after it.
  const going = e.store.atomic((): Train[] => {
    if (advance) e.store.updateDeparture(time.id, { next_run_at: nextAfter(time, now) });
    if (missed) { log('missed', 'Saidone 当时没在运行，按设置跳过'); return []; }
    const trains = e.db.listTrains(time.project_id).filter((x) => !x.express && !e.trainOver(x));
    const ready = trains.filter((x) => e.aboard(x).length > 0 && e.trainBlocks(x).length > 0);
    if (!ready.length) {
      const building = trains.reduce((n, x) => n + e.pendingLanes(x).length, 0);
      log('skipped', building ? `车上没有做完的需求，还有 ${building} 条 lane 在做` : '没有新内容');
      return [];
    }
    return ready.flatMap((train) => {
      if (e.cards({ trainId: train.id }).some((x) => x.payload.stopped || x.payload.reason !== 'confirm_departure')) { log('reminded', '这趟车停着，等你处理', train); return []; }
      if (train.status === 'verifying' || train.merged_sha || train.due_at) { log('skipped', '这趟车已经在发了', train); return []; }
      const asks = !e.confirmed(train);
      log(asks ? 'reminded' : 'left', asks ? '流水线有「确认」，等你点发车' : null, train);
      e.setTrain(train.id, { due_at: now });
      return [train];
    });
  });
  for (const train of going) {
    if (e.confirmed(train)) {
      leaveBehind(e, train);
      if (!train.merged_sha) e.setTrain(train.id, { status: 'verifying' });
    }
    // Force: a question that is already there is asked anew, so that it is noticed.
    void e.kickTrain(train.id, true);
  }
}

export function departures(e: FlowEngine, projectId: string): DeparturesResponse {
  return {
    times: e.store.listDepartures(projectId),
    runs: e.store.listDepartureRuns(projectId, SHOWN).map((x) => {
      const train = x.train_id ? e.db.getTrain(x.train_id) : null;
      const view = train && trainView(e, train);
      return { ...x, train_name: train?.name ?? null, now: view && { phase: view.phase, step: view.step } };
    }),
  };
}
