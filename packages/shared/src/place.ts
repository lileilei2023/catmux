// Where Saidone itself runs: on the computer in front of the user, reaching the
// others over SSH ("light"), or installed on one of them ("resident"), which then
// goes on by itself while this computer sleeps. The page stays at the same address.

export type PlaceMode = 'light' | 'resident';

/** Stands for this computer in the data while Saidone runs on another one, which cannot reach it. */
export const ORIGIN_HOST_ID = 'host_origin';

export interface PlaceStep { label: string; state: 'todo' | 'doing' | 'done' | 'failed' }

export interface PlaceCheck {
  label: string;
  /** stop: it cannot be done. warn: it can, but something will not work. */
  state: 'ok' | 'warn' | 'stop';
  detail: string;
}

export interface PlaceMove { to: PlaceMode; device: string; steps: PlaceStep[]; error: string | null; done: boolean }

export interface PlaceInfo {
  mode: PlaceMode;
  /** This computer. */
  here: string;
  /** Where it is installed in resident mode. */
  device: { id: string; name: string } | null;
  /** Resident: whether it can be reached right now, and why not. */
  link: { up: boolean; note: string | null } | null;
  /** The last switch, until the next one. */
  move: PlaceMove | null;
  /** False on a page opened on the other computer itself: switching is done from where it came. */
  can_move: boolean;
}

export interface PlaceCheckResult { checks: PlaceCheck[]; ok: boolean }
