import type { Run, Task, TaskRunSpan } from '@/lib/types';

export type Phase = 'queue' | 'run' | 'review' | 'retry';
type Interval = { start: number; end: number };
type Segment = Interval & { phase: Phase; run: TaskRunSpan | Run; round: number };

export function runSegments(task: Task, now: number): Segment[] {
  const result: Segment[] = [];
  const runs = task.run_spans?.length ? task.run_spans : task.latest_run ? [task.latest_run] : [];
  runs.forEach((run, i) => {
    const created = Date.parse(run.created_at);
    const started = Date.parse(run.started_at ?? '');
    const end = run.ended_at ? Date.parse(run.ended_at) : run.state !== 'ended' ? now : NaN;
    const waitEnd = Number.isFinite(started) ? started : end;
    if (waitEnd > created) result.push({ phase:'queue', start:created, end:waitEnd, run, round:i+1 });
    if (end >= started) {
      const retry = i > 0 && runs[i-1]?.exit_kind && runs[i-1]?.exit_kind !== 'completed';
      result.push({ phase:task.review_of_json ? 'review' : retry ? 'retry' : 'run', start:started, end, run, round:i+1 });
    }
  });
  return result;
}

// Retain the relative length of every occupied interval. Only the idle time between
// disjoint bands can shrink, with exactly the same projection for ticks and spans.
export function activeAxis(spans: readonly Interval[], start: number, end: number) {
  const bands: Interval[] = [];
  const sorted = spans.filter(s => s.end >= start && s.start <= end).sort((a,b) => a.start - b.start);
  for (const span of sorted) {
    const left = Math.max(start, span.start);
    const right = Math.min(end, Math.max(span.end, left + 1));
    const last = bands.at(-1);
    if (last && last.end >= left) last.end = Math.max(last.end, right);
    else bands.push({start:left, end:right});
  }

  const active = bands.reduce((sum,b) => sum + b.end - b.start, 0);
  const idleCap = Math.max(1, active * 0.12 / Math.max(1,bands.length));
  const breaks: Interval[] = [];
  const pieces: (Interval & { x: number; width: number })[] = [];
  let width = 0;
  function add(a: number, b: number, idle: boolean) {
    if (b <= a) return;
    const size = idle && bands.length ? Math.min(b-a, idleCap) : b-a;
    pieces.push({start:a, end:b, x:width, width:size});
    if (size < b-a) breaks.push({start:a,end:b});
    width += size;
  }
  let cursor = start;
  for (const band of bands) {
    add(cursor, band.start, true);
    add(band.start, band.end, false);
    cursor = band.end;
  }
  add(cursor, end, true);
  return { breaks,
    project(time: number) {
      const piece = pieces.find(p => time < p.end);
      if (!piece) return 1;
      return (piece.x + Math.max(0,time-piece.start)/(piece.end-piece.start)*piece.width)/width;
    },
    at(ratio: number) {
      const x = ratio*width;
      const piece = pieces.find(p => x < p.x+p.width);
      return piece ? piece.start + (x-piece.x)/piece.width*(piece.end-piece.start) : end;
    },
  };
}
