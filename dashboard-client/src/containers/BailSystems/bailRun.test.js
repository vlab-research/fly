import {
  progressLabel, isUnfinished, countOrDash, attemptRows, latestRun,
} from './bailRun';

describe('bailRun', () => {
  const run = { users_matched: 10, users_targeted: 8, users_sent: 5 };

  it('labels an interrupted or running run with sent of targeted', () => {
    expect(progressLabel({ ...run, status: 'interrupted' })).toBe('interrupted, 5 of 8');
    expect(progressLabel({ ...run, status: 'running' })).toBe('running, 5 of 8');
  });

  it('falls back to matched when targeted is absent', () => {
    expect(progressLabel({ users_matched: 10, status: 'running' })).toBe('running, 0 of 10');
  });

  it('has no label for a finished run or an event from an older exodus', () => {
    expect(progressLabel({ ...run, status: 'finished' })).toBe(null);
    expect(progressLabel(run)).toBe(null);
    expect(isUnfinished(null)).toBe(false);
  });

  it('shows a dash for counts that are absent but keeps zero', () => {
    expect(countOrDash(undefined)).toBe('-');
    expect(countOrDash(null)).toBe('-');
    expect(countOrDash(0)).toBe(0);
  });

  it('reads attempts from a bare list or an envelope', () => {
    expect(attemptRows([{ userid: 'a' }])).toEqual([{ userid: 'a' }]);
    expect(attemptRows({ attempts: [{ userid: 'b' }] })).toEqual([{ userid: 'b' }]);
    expect(attemptRows(undefined)).toEqual([]);
  });

  it('prefers last_run over last_event so a later error does not hide a run', () => {
    const lastRun = { status: 'interrupted' };
    expect(latestRun({ last_event: { event_type: 'error' }, last_run: lastRun })).toBe(lastRun);
  });

  it('keeps last_run null when there is no run, and falls back when it is absent', () => {
    expect(latestRun({ last_event: { a: 1 }, last_run: null })).toBe(null);
    expect(latestRun({ last_event: { a: 1 } })).toEqual({ a: 1 });
  });
});
