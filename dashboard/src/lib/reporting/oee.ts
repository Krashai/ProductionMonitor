/**
 * Plan-aware Availability/OEE calculations.
 *
 * This module is intentionally pure — it does not touch Prisma or any
 * runtime side-effect. The caller is responsible for loading plans,
 * history samples, scrap counts, and the "prior status" (the last
 * history sample before `from`, if any) and feeding them in.
 *
 * Availability is computed strictly inside planned production windows:
 *
 *     availability = running_time_inside_plan / (planned_time - no_data_time)
 *
 * Time without a PLC connection is neither work nor downtime. It is
 * reported separately as `noDataTimeMs`. When the whole planned time has
 * no data, `hasPlan` stays true but `availability` and `oee` are null.
 *
 * A line with no plan overlap in the window has `hasPlan=false` and
 * `availability=null` / `oee=null`. Aggregations (hall / factory) must
 * ignore unplanned lines when computing averages.
 */

export interface Plan {
  startTime: Date;
  endTime: Date;
}

export interface HistorySample {
  time: Date;
  status: boolean;
  /** `false`: no PLC data from this moment until the next sample. */
  isOnline?: boolean;
}

/**
 * Silence longer than this means the gateway is down, so the state after
 * `lastSeenAt` is unknown. Same threshold as `useLineStaleness.ts`.
 */
export const NO_DATA_AFTER_MS = 60_000;

export interface LineComputationInput {
  from: Date;
  to: Date;
  /** Current wall-clock. Plans are clipped to `min(to, now)` to avoid
   * counting future planned time against a line that hasn't had a
   * chance to run yet. */
  now: Date;
  plans: Plan[];
  /** History samples inside `[from, to]`, sorted ascending by `time`. */
  history: HistorySample[];
  /** Status that was active immediately before `from`. If unknown
   * (no sample before `from` ever existed) pass `false`. */
  priorStatus: boolean;
  /** `false` when the connection was already lost before `from`. */
  priorOnline?: boolean;
  /** Last heartbeat of the gateway for this line. */
  lastSeenAt?: Date | null;
  scrapCount: number;
}

type StateInput = Omit<LineComputationInput, 'scrapCount'>;

export interface LineComputed {
  hasPlan: boolean;
  plannedTimeMs: number;
  workingTimeMs: number;
  /** Part of `plannedTimeMs` without a PLC connection. */
  noDataTimeMs: number;
  availability: number | null;
  oee: number | null;
  scrapCount: number;
}

interface Interval {
  start: number; // ms since epoch
  end: number;
}

/**
 * Merge a list of intervals: dedupe overlaps, sort ascending, return
 * disjoint intervals covering the same set. Zero-length intervals
 * (`start >= end`) are dropped.
 */
function mergeIntervals(intervals: Interval[]): Interval[] {
  const valid = intervals.filter((iv) => iv.end > iv.start);
  if (valid.length === 0) return [];
  valid.sort((a, b) => a.start - b.start);
  const out: Interval[] = [{ ...valid[0] }];
  for (let i = 1; i < valid.length; i++) {
    const last = out[out.length - 1];
    const cur = valid[i];
    if (cur.start <= last.end) {
      last.end = Math.max(last.end, cur.end);
    } else {
      out.push({ ...cur });
    }
  }
  return out;
}

/** Intersect two interval lists. Both must be sorted and disjoint. */
function intersectIntervals(a: Interval[], b: Interval[]): Interval[] {
  const out: Interval[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const start = Math.max(a[i].start, b[j].start);
    const end = Math.min(a[i].end, b[j].end);
    if (end > start) out.push({ start, end });
    if (a[i].end < b[j].end) i++;
    else j++;
  }
  return out;
}

function sumDuration(intervals: Interval[]): number {
  return intervals.reduce((acc, iv) => acc + (iv.end - iv.start), 0);
}

export type LineState = 'running' | 'stopped' | 'noData';

export interface StateInterval extends Interval {
  state: LineState;
}

function stateOf(status: boolean, isOnline: boolean | undefined): LineState {
  if (isOnline === false) return 'noData';
  return status ? 'running' : 'stopped';
}

/**
 * Split `[from, min(to, now))` into consecutive states of the line.
 * Neighbours always differ, because the gateway also writes a sample when
 * only the speed changes.
 */
export function buildStateIntervals(input: Omit<StateInput, 'plans'>): StateInterval[] {
  const from = input.from.getTime();
  const upperBound = Math.min(input.to.getTime(), input.now.getTime());
  if (upperBound <= from) return [];

  // Samples before `from` should have been collapsed into the prior state
  // by the caller.
  const changes = input.history
    .map((h) => ({ time: h.time.getTime(), state: stateOf(h.status, h.isOnline) }))
    .filter((h) => h.time >= from && h.time < upperBound)
    .sort((a, b) => a.time - b.time);

  const lastSeen = input.lastSeenAt?.getTime();
  if (lastSeen !== undefined && input.now.getTime() - lastSeen > NO_DATA_AFTER_MS) {
    // The heartbeat is throttled, so the last sample can be a bit newer.
    const silentFrom = Math.max(lastSeen, from, changes.at(-1)?.time ?? from);
    if (silentFrom < upperBound) changes.push({ time: silentFrom, state: 'noData' });
  }

  const out: StateInterval[] = [];
  let state = stateOf(input.priorStatus, input.priorOnline);
  let start = from;
  const close = (end: number) => {
    const last = out[out.length - 1];
    if (end <= start) return;
    if (last?.state === state) last.end = end;
    else out.push({ start, end, state });
  };
  for (const change of changes) {
    close(change.time);
    state = change.state;
    start = change.time;
  }
  close(upperBound);
  return out;
}

/** Clip and merge plans to the computable window `[from, min(to, now)]`. */
function buildPlanIntervals(input: StateInput): Interval[] {
  const from = input.from.getTime();
  const upperBound = Math.min(input.to.getTime(), input.now.getTime());
  if (upperBound <= from) return [];

  const clipped: Interval[] = input.plans
    .map((p) => ({
      start: Math.max(p.startTime.getTime(), from),
      end: Math.min(p.endTime.getTime(), upperBound),
    }))
    .filter((iv) => iv.end > iv.start);

  return mergeIntervals(clipped);
}

export function computeLineReport(input: LineComputationInput): LineComputed {
  const planIntervals = buildPlanIntervals(input);
  const plannedTimeMs = sumDuration(planIntervals);
  const hasPlan = plannedTimeMs > 0;

  if (!hasPlan) {
    return {
      hasPlan: false,
      plannedTimeMs: 0,
      workingTimeMs: 0,
      noDataTimeMs: 0,
      availability: null,
      oee: null,
      scrapCount: input.scrapCount,
    };
  }

  const states = buildStateIntervals(input);
  const timeInPlan = (state: LineState) =>
    sumDuration(intersectIntervals(states.filter((iv) => iv.state === state), planIntervals));
  const workingTimeMs = timeInPlan('running');
  const noDataTimeMs = timeInPlan('noData');

  const knownTimeMs = plannedTimeMs - noDataTimeMs;
  const availability = knownTimeMs > 0 ? (workingTimeMs / knownTimeMs) * 100 : null;
  const oee = availability;

  return {
    hasPlan: true,
    plannedTimeMs,
    workingTimeMs,
    noDataTimeMs,
    availability,
    oee,
    scrapCount: input.scrapCount,
  };
}

export interface Incident {
  startTime: Date;
  endTime: Date;
  durationMs: number;
}

/** Shorter stops are not reported as incidents. */
export const INCIDENT_THRESHOLD_MS = 10 * 60 * 1000;

/**
 * Stops of at least {@link INCIDENT_THRESHOLD_MS} inside planned time.
 *
 * Works on merged intervals, not on raw samples: the gateway also writes a
 * sample when only the speed changes, so one stop can span many samples.
 */
export function findIncidents(input: StateInput): Incident[] {
  const stopped = buildStateIntervals(input).filter((iv) => iv.state === 'stopped');
  return intersectIntervals(stopped, buildPlanIntervals(input))
    .filter((iv) => iv.end - iv.start >= INCIDENT_THRESHOLD_MS)
    .map((iv) => ({
      startTime: new Date(iv.start),
      endTime: new Date(iv.end),
      durationMs: iv.end - iv.start,
    }));
}

export interface PlannedAggregate {
  avgOee: number | null;
  avgAvailability: number | null;
  plannedLineCount: number;
  totalScrap: number;
}

/**
 * Aggregate a list of line reports, averaging ONLY over lines with
 * `hasPlan=true`. Scrap is summed across all lines (planned or not)
 * because scrap events are meaningful even outside of planned time.
 * Lines without any data in planned time have no result to average.
 */
export function aggregatePlannedLines(lines: LineComputed[]): PlannedAggregate {
  const planned = lines.filter((l) => l.hasPlan);
  const totalScrap = lines.reduce((acc, l) => acc + l.scrapCount, 0);

  const average = (values: Array<number | null>) => {
    const known = values.filter((v) => v !== null);
    return known.length > 0 ? known.reduce((acc, v) => acc + v, 0) / known.length : null;
  };

  return {
    avgOee: average(planned.map((l) => l.oee)),
    avgAvailability: average(planned.map((l) => l.availability)),
    plannedLineCount: planned.length,
    totalScrap,
  };
}

export interface HealthDistribution {
  green: number; // > 85
  yellow: number; // [60, 85]
  red: number; // < 60
  total: number;
}

/**
 * Bucket planned lines into health categories. Unplanned lines are
 * excluded entirely (not "red") because a missing plan is not a
 * performance problem — it's a planning gap.
 *
 * Thresholds match the reporting UI ribbons: > 85% green, 60-85%
 * yellow, < 60% red. `85` itself lands in yellow; `>85` is strict.
 */
export function buildHealthDistribution(
  lines: LineComputed[]
): HealthDistribution {
  const planned = lines.filter((l) => l.hasPlan && l.oee !== null);
  let green = 0;
  let yellow = 0;
  let red = 0;
  for (const l of planned) {
    const oee = l.oee!;
    if (oee > 85) green++;
    else if (oee >= 60) yellow++;
    else red++;
  }
  return { green, yellow, red, total: planned.length };
}
