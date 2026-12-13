import { expect, it } from "vitest";
import * as jobs from "../src/server/jobs";
import type { Queryable } from "../src/server/db";
import { FakeStorage, setup } from "./harness";

it("honors lock, completion and superseding-claim grace using the database clock", async () => {
  const check = (jobs as unknown as { temporaryClaimRemovable?: (db: Queryable, owner: { jobId: string; claimedAt: string }) => Promise<boolean> }).temporaryClaimRemovable;
  expect(check).toBeTypeOf("function");
  const { db, recordingId } = await setup(new FakeStorage());
  try {
    const owner = { jobId: "scratch-policy", claimedAt: "2026-01-01T00:00:00Z" };
    await db.query(`INSERT INTO jobs (id, type, recording_id, status, attempts, locked_until, run_after)
      VALUES ($1, 'process_recording', $2, 'running', 2, now() + interval '10 minutes', now() - interval '1 minute')`, [owner.jobId, recordingId]);
    expect(await check!(db, owner)).toBe(false);
    await db.query("UPDATE jobs SET run_after = now() - interval '11 minutes' WHERE id = $1", [owner.jobId]);
    expect(await check!(db, owner)).toBe(true);
    const [current] = await db.query<{ claimed_at: string }>("SELECT run_after::text AS claimed_at FROM jobs WHERE id = $1", [owner.jobId]);
    expect(await check!(db, { ...owner, claimedAt: current!.claimed_at })).toBe(false);
    await db.query("UPDATE jobs SET status = 'failed', locked_until = NULL, finished_at = now() WHERE id = $1", [owner.jobId]);
    expect(await check!(db, owner)).toBe(false);
    await db.query("UPDATE jobs SET finished_at = now() - interval '11 minutes' WHERE id = $1", [owner.jobId]);
    expect(await check!(db, owner)).toBe(true);
    await db.query("DELETE FROM jobs WHERE id = $1", [owner.jobId]);
    expect(await check!(db, owner)).toBe(true);
  } finally { await db.close(); }
});

it("runs temporary sweeps at the expiry cadence and never overlaps them", async () => {
  const { mkdtemp, mkdir, rm, utimes, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { vi } = await import("vitest");
  const root = await mkdtemp(join(tmpdir(), "sweep-test-"));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = root;
  try {
    const instanceFn = (jobs as unknown as { scratchInstance?: (url?: string) => string }).scratchInstance;
    expect(instanceFn).toBeTypeOf("function");
    const dir = join(root, "tapry-job-test");
    await mkdir(dir);
    await writeFile(join(dir, ".tapry-owner"), JSON.stringify({ jobId: "job_1", attempts: 1, claimedAt: "2026-01-01T00:00:00Z", instance: instanceFn!() }));
    const old = new Date(Date.now() - 60 * 60_000);
    await utimes(dir, old, old);
    let complete!: () => void;
    const query = vi.fn(() => new Promise<Array<{ removable: boolean }>>((resolve) => { complete = () => resolve([{ removable: false }]); }));
    const runner = new jobs.JobRunner({ query } as never, {} as never, { ffmpeg: "unused", ffprobe: "unused" });
    const internal = runner as unknown as { sweepTemporary: () => void; temporarySweep: Promise<void>; nextTemporarySweep: number };
    internal.sweepTemporary();
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(1));
    const next = internal.nextTemporarySweep;
    expect(next - Date.now()).toBeGreaterThan(9 * 60_000);
    internal.nextTemporarySweep = 0;
    internal.sweepTemporary();
    expect(query).toHaveBeenCalledTimes(1);
    complete();
    await internal.temporarySweep;
    internal.sweepTemporary();
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(2));
    complete();
    await internal.temporarySweep;
  } finally {
    if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps the purge lease token and scratch claim timestamp from the same claim", async () => {
  const storage = new FakeStorage();
  const { db, recordingId } = await setup(storage);
  try {
    await db.query("INSERT INTO jobs (id, type, recording_id, status, attempts) VALUES ('lease-and-scratch', 'purge_raw', $1, 'queued', 0)", [recordingId]);
    const runner = new jobs.JobRunner(db, storage, { ffmpeg: "unused", ffprobe: "unused" });
    const claim = await (runner as unknown as { claim: () => Promise<{ id: string; locked_until: string; claimedAt: string } | null> }).claim();
    expect(claim).toMatchObject({ id: "lease-and-scratch", locked_until: expect.any(String), claimedAt: expect.any(String) });
    const [row] = await db.query<{ locked_until: string; claimed_at: string }>("SELECT locked_until::text AS locked_until, run_after::text AS claimed_at FROM jobs WHERE id = 'lease-and-scratch'");
    expect(claim?.locked_until).toBe(row?.locked_until);
    expect(claim?.claimedAt).toBe(row?.claimed_at);
  } finally { await db.close(); }
});
