/** A time of day on some days, as far as it can be written that way. */
export interface Clock { days: string; time: string }

export const DAYS: Array<{ value: string; label: string }> = [
  { value: '*', label: '每天' }, { value: '1-5', label: '工作日' },
  ...['一', '二', '三', '四', '五', '六', '日'].map((x, i) => ({ value: String((i + 1) % 7), label: `每周${x}` })),
];

export function toCron({ days, time }: Clock): string {
  const [hour, minute] = time.split(':').map(Number);
  return `${minute} ${hour} * * ${days}`;
}

/** null when the expression says more than a time of day. */
export function fromCron(expr: string): Clock | null {
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-6])$/.exec(expr.trim());
  if (!m || Number(m[1]) > 59 || Number(m[2]) > 23) return null;
  return { days: m[3], time: `${m[2].padStart(2, '0')}:${m[1].padStart(2, '0')}` };
}

export function cronText(expr: string): string {
  const clock = fromCron(expr);
  return clock ? `${DAYS.find(x => x.value === clock.days)!.label} ${clock.time}` : expr;
}
