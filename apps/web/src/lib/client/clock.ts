// NTP-style clock offset estimate against /api/time. Will move to packages/sync
// together with the post-recording alignment code.

/**
 * This device's clock for everything compared with the server: the steady clock the browser
 * started at page load, unlike Date.now() unaffected by the system clock being adjusted (NTP,
 * waking from sleep) during a session. The offset estimate is measured on it too.
 */
export const localNow = () => performance.timeOrigin + performance.now();

export interface ClockEstimate {
  /** Add to localNow() to get server time. */
  offsetMs: number;
  /** Round trip of the best (lowest-latency) sample. */
  rttMs: number;
  samples: number;
}

/**
 * Takes `samples` round trips and keeps the one with the smallest RTT: its midpoint is
 * the least affected by queuing delay, so its offset estimate is the most accurate.
 * If all samples fail, a caller may offer one fallback request with a longer deadline.
 */
export async function estimateClock(
  fetchServerTime: () => Promise<number>,
  opts: { samples?: number; now?: () => number; signal?: AbortSignal; fallback?: () => Promise<number> } = {},
): Promise<ClockEstimate> {
  const now = opts.now ?? localNow;
  const n = opts.samples ?? 5;
  let best: { rtt: number; offset: number } | null = null;
  let samples = 0;
  const takeSample = async (fetchTime: () => Promise<number>) => {
    if (opts.signal?.aborted) throw opts.signal.reason;
    const t0 = now();
    const server = await fetchTime().catch(() => NaN);
    if (!Number.isFinite(server)) return null;
    const rtt = now() - t0;
    return { rtt, offset: server - (t0 + rtt / 2) };
  };
  for (let i = 0; i < n; i++) {
    const sample = await takeSample(fetchServerTime);
    if (!sample) continue;
    samples++;
    if (!best || sample.rtt < best.rtt) best = sample;
  }
  if (!best && opts.fallback) {
    best = await takeSample(opts.fallback);
    if (best) samples++;
  }
  if (opts.signal?.aborted) throw opts.signal.reason;
  if (!best) throw new Error("Could not get a clock sample");
  return { offsetMs: Math.round(best.offset), rttMs: Math.round(best.rtt), samples };
}
