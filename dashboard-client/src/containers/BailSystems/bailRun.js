// Run progress as reported by exodus. Every field is absent when exodus
// predates attempt recording, so each helper has to cope with undefined.

export const STATUS_COLORS = {
  finished: 'green',
  running: 'blue',
  interrupted: 'orange',
};

const present = n => n !== undefined && n !== null;

// The run whose progress to show: the latest execution, which an error event
// written afterwards must not hide. An exodus without last_run has only
// last_event.
export const latestRun = record => (
  record.last_run !== undefined ? record.last_run : record.last_event
);

export const isUnfinished = event => (
  !!event && !!event.status && event.status !== 'finished'
);

// "interrupted, 3589 of 4339" for a run that has not finished, else null.
export const progressLabel = (event) => {
  if (!isUnfinished(event)) return null;
  const targeted = present(event.users_targeted) ? event.users_targeted : event.users_matched;
  return `${event.status}, ${event.users_sent || 0} of ${targeted}`;
};

export const countOrDash = n => (present(n) ? n : '-');

// The attempts endpoint answers with a list, bare or under `attempts`.
export const attemptRows = reply => (
  Array.isArray(reply) ? reply : (reply && reply.attempts) || []
);
