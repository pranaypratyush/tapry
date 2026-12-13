import { describe, expect, it } from "vitest";
import { UploadService } from "../src/server/uploads";
import type { Db } from "../src/server/db";
import type { Storage } from "../src/server/storage";
import type { Participant } from "../src/server/live";

const participant = { id: "p", sessionId: "s" } as Participant;
const body = { stoppedAt: 1, lastSeq: null, interrupted: false };
const liveRecording = { deleted_at: null, raw_deleted_at: null };

type FixtureQuery = (sql: string, params?: unknown[]) => Promise<unknown[]>;
function fixtureDb(query: FixtureQuery): Db {
  return { query, transaction: async (fn: (tx: { query: FixtureQuery }) => unknown) => fn({ query }) } as unknown as Db;
}

function service(maxSeq: number, missing: number[] = []) {
  const queries: string[] = [];
  const track = { id: "t", kind: "audio", status: "recording", recording_id: "r", stopped_at: null };
  const query = async (sql: string) => {
    queries.push(sql);
    if (sql.includes("JOIN recordings")) return [{ ...track, ...liveRecording }];
    if (sql.includes("FOR NO KEY UPDATE")) return [liveRecording];
    if (sql.includes("FOR UPDATE")) return [track];
    if (sql.includes("max(seq)")) return [{ max_seq: maxSeq }];
    if (sql.includes("generate_series")) return [{ missing }];
    return [];
  };
  return { uploads: new UploadService(fixtureDb(query), {} as Storage), queries };
}

describe("completion sequence bounds", () => {
  it("rejects a sparse huge committed sequence before generating missing sequences", async () => {
    const { uploads, queries } = service(10_000_000);
    await expect(uploads.completeTrack(participant, "t", body)).rejects.toMatchObject({ code: "last_seq_too_high" });
    expect(queries.some((sql) => sql.includes("generate_series"))).toBe(false);
  });

  it("bounds a huge explicit lastSeq even when a sparse chunk was committed", async () => {
    const { uploads, queries } = service(10_000_000);
    await expect(uploads.completeTrack(participant, "t", { ...body, lastSeq: 10_000_000 }))
      .rejects.toMatchObject({ code: "last_seq_too_high" });
    expect(queries.some((sql) => sql.includes("generate_series"))).toBe(false);
  });

  it("caps repeated legacy responses while reporting their full count", async () => {
    const large = Array.from({ length: 10_002 }, (_, seq) => seq);
    const db = fixtureDb(async (sql) => {
      if (sql.includes("JOIN recordings")) return [{ recording_id: "r", stopped_at: null, ...liveRecording }];
      if (sql.includes("FOR NO KEY UPDATE")) return [liveRecording];
      if (sql.includes("FOR UPDATE")) {
        return [{ status: "complete", last_seq: 10_001,
          missing_seqs: sql.includes("missing_seqs[1:10001]") ? large.slice(0, 10_001) : large,
          missing_count: large.length }];
      }
      return [];
    });
    const result = await new UploadService(db, {} as Storage).completeTrack(participant, "t", body);
    expect(result.missingSeqs).toHaveLength(10_001);
    expect(result.missingCount).toBe(10_002);
  });

  it("returns every missing sequence for a three hour track", async () => {
    const { uploads } = service(2700, [2, 700, 2699]);
    await expect(uploads.completeTrack(participant, "t", { ...body, lastSeq: 2700 }))
      .resolves.toMatchObject({ lastSeq: 2700, missingSeqs: [2, 700, 2699] });
  });

  it("accepts a later chunk arriving before earlier chunks", async () => {
    const inserted: number[] = [];
    const db = fixtureDb(async (sql, params) => {
      if (sql.includes("JOIN recordings")) return [{ recording_id: "r", stopped_at: null, ...liveRecording }];
      if (sql.includes("FOR NO KEY UPDATE")) return [liveRecording];
      if (sql.includes("INSERT INTO chunks")) {
        const seq = params?.[1] as number;
        inserted.push(seq);
        return [{ seq }];
      }
      if (sql.includes("SELECT kind, status FROM tracks")) return [{ kind: "audio", status: "recording" }];
      return [];
    });
    const storage = { head: async () => ({ bytes: 3, sha256: "hash" }) } as unknown as Storage;
    const uploads = new UploadService(db, storage);
    for (const seq of [2700, 0, 1]) await uploads.commitChunk(participant, "t", seq, { bytes: 3, sha256: "hash", startTs: 0, endTs: 1 });
    expect(inserted).toEqual([2700, 0, 1]);
  });
});
