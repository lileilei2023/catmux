import type { Artifact, GateReport } from '@relay/shared';
import { expect, it } from 'vitest';
import { reportTitle } from '../components/Inspector';

const report = (passed: boolean): GateReport => ({ passed, checkedAt: 1, checks: [] });
const art = (extra: Partial<Artifact>): Artifact => ({
  id: 1, session_id: 's', task_id: null, kind: 'gate_report', path_or_ref: 'a'.repeat(40), summary: null, meta: {}, created_at: 1, ...extra,
} as Artifact);

it('names a report of the checks by its result and what was checked, not by the commit', () => {
  expect(reportTitle(art({ meta: { report: report(false), about: '#12 登录页' } }))).toBe('没通过 · #12 登录页');
  expect(reportTitle(art({ meta: { report: report(true), about: '#12 登录页 等 3 项' } }))).toBe('通过 · #12 登录页 等 3 项');
  expect(reportTitle(art({ meta: { report: report(true) } }))).toBe('通过');
  expect(reportTitle(art({}))).toBe('检查报告');
  expect(reportTitle(art({ kind: 'doc', path_or_ref: 'a.md' }))).toBeNull();
});
