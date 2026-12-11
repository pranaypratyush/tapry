import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { expectOk, FakeStorage, setup } from "./harness";

// Python's zipfile reads ZIP64 and UTF-8 names correctly, so it checks the archive independently.
const hasPython = (() => {
  try {
    execFileSync("python3", ["-c", "import zipfile"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** Names, sizes and contents of a zip, as Python's zipfile reads them (after testzip() passes). */
function readZip(data: Buffer): Array<{ name: string; size: number; text: string }> {
  const file = join(mkdtempSync(join(tmpdir(), "tapry-zip-")), "x.zip");
  writeFileSync(file, data);
  const script = `
import json, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
assert z.testzip() is None, "bad CRC"
print(json.dumps([{"name": i.filename, "size": i.file_size, "text": z.read(i).decode("utf-8", "replace")} for i in z.infolist()]))`;
  return JSON.parse(execFileSync("python3", ["-I", "-c", script, file]).toString());
}

describe("zip download", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  let storage: FakeStorage;

  beforeEach(async () => {
    storage = new FakeStorage();
    t = await setup(storage);
    await expectOk(t.client({ token: t.host.token }).post(`/sessions/${t.sessionId}/recordings/${t.recordingId}/stop`));
  });

  const zipPath = `/studios/STUDIO/recordings/REC/zip`;
  const url = () => `https://app.test/api${zipPath.replace("STUDIO", t.studio.id).replace("REC", t.recordingId)}`;
  const download = (cookie = [...t.hostBrowser.jar].map(([k, v]) => `${k}=${v}`).join("; ")) =>
    t.fetchFor()(url(), { headers: { host: "app.test", cookie } });

  async function addOutput(id: string, kind: string, fileName: string, content: string) {
    const key = `outputs/${t.sessionId}/${t.recordingId}/${id}`;
    storage.put(key, content);
    await t.db.query(
      `INSERT INTO outputs (id, recording_id, kind, file_name, content_type, storage_key, bytes)
       VALUES ($1, $2, $3, $4, 'application/octet-stream', $5, $6)`,
      [id, t.recordingId, kind, fileName, key, Buffer.byteLength(content)],
    );
  }

  async function processed() {
    await addOutput("out_a", "audio", "Zoë - audio.wav", "RIFF audio of Zoë");
    await addOutput("out_c", "combined", "Combined.mp4", "combined video bytes");
    await addOutput("out_t", "transcript", "Transcript.txt", "[00:00] Zoë: hello");
    await t.db.query("UPDATE recordings SET processing = 'ready' WHERE id = $1", [t.recordingId]);
  }

  it.skipIf(!hasPython)("streams every file of the recording into one valid zip, byte for byte", async () => {
    await processed();
    const res = await download();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="My Podcast - \d{4}-\d\d-\d\d \d\d\.\d\d UTC - r1\.zip"/);
    const body = Buffer.from(await res.arrayBuffer());
    // The announced length is exact, so browsers show real progress.
    expect(Number(res.headers.get("content-length"))).toBe(body.length);

    const [about, ...entries] = readZip(body);
    // First: which set of files this is and whose recordings are in it.
    expect(about).toMatchObject({ name: "About these files.txt" });
    expect(about!.text).toMatch(/^About these files: My Podcast, Recording 1\nRevision 1/);
    expect(about!.text).toContain("In these files: ");
    expect(about!.text).toContain("Missing from these files: nothing.");
    expect(entries.slice(0, 3)).toEqual([
      { name: "Combined.mp4", size: 20, text: "combined video bytes" },
      { name: "Zoë - audio.wav", size: 18, text: "RIFF audio of Zoë" },
      { name: "Transcript.txt", size: 19, text: "[00:00] Zoë: hello" },
    ]);
    // Then what is made on the spot (not from storage): the timeline projects for editors, and last the consent record.
    expect(entries.slice(3).map((e) => e.name)).toEqual(["Timeline.otio", "Timeline.fcpxml", "Timeline.rpp", "Consent record - Recording 1.txt"]);
    expect(entries[5]!.text).toContain('FILE "Zoë - audio.wav"');
    expect(entries[6]).toMatchObject({ name: "Consent record - Recording 1.txt", text: expect.stringMatching(/^Consent record: My Podcast, Recording 1/) });
    expect(entries).toHaveLength(7);
    expect(storage.reads).toHaveLength(3);
  });

  it.skipIf(!hasPython)("includes AAC delivery files in downloads and uses editing audio in the project", async () => {
    await processed();
    await addOutput("out_aac", "audio_delivery", "Zoë - audio.m4a", "guest AAC bytes");
    await addOutput("out_mix_aac", "audio_delivery", "Combined.m4a", "mixed AAC bytes");
    const res = await download();
    expect(res.status).toBe(200);
    const entries = readZip(Buffer.from(await res.arrayBuffer()));
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "Zoë - audio.m4a", text: "guest AAC bytes" }),
      expect.objectContaining({ name: "Combined.m4a", text: "mixed AAC bytes" }),
    ]));
    const reaper = entries.find((entry) => entry.name === "Timeline.rpp")!.text;
    expect(reaper).toContain('FILE "Zoë - audio.wav"');
    expect(reaper).not.toContain(".m4a");
  });

  // An editor who downloads before a guest's upload has arrived must be able to tell that zip
  // from the complete one made later, without opening both.
  it.skipIf(!hasPython)("says in its name and inside whose recording is missing, and which revision it is", async () => {
    await processed();
    // The files were made while the guest's track was still uploading (registered, not complete),
    // and one track was unreadable.
    const track = await t.call(`/sessions/${t.sessionId}/tracks`, { recordingId: t.recordingId, kind: "audio", mimeType: "audio/webm;codecs=opus", startedAt: t.now() });
    expect(track.status).toBe(201);
    await t.db.query("UPDATE recordings SET revision = 1, skipped_tracks = $2 WHERE id = $1", [t.recordingId, JSON.stringify([{ name: "Host", kind: "video" }])]);
    const early = await download();
    const guestName = "Guest";
    const disposition = decodeURIComponent(early.headers.get("content-disposition")!);
    expect(disposition).toContain(" UTC - r1 - missing ");
    expect(disposition).toContain(guestName);
    const [about] = readZip(Buffer.from(await early.arrayBuffer()));
    expect(about!.text).toContain("Revision 1");
    expect(about!.text).toContain("Missing from these files:\n");
    expect(about!.text).toMatch(/- Guest's audio: its upload hadn't finished when these files were made/);
    expect(about!.text).toContain("- Host's video: it couldn't be read");

    // The upload arrives and the files are made again: the next number, and nobody missing.
    await t.db.query("UPDATE tracks SET status = 'complete' WHERE recording_id = $1", [t.recordingId]);
    await t.db.query("UPDATE recordings SET revision = 2, skipped_tracks = '[]' WHERE id = $1", [t.recordingId]);
    const later = await download();
    expect(decodeURIComponent(later.headers.get("content-disposition")!)).toMatch(/ UTC - r2\.zip/);
    const [aboutLater] = readZip(Buffer.from(await later.arrayBuffer()));
    expect(aboutLater!.text).toContain("Revision 2");
    expect(aboutLater!.text).toContain("Missing from these files: nothing.");
  });

  it.skipIf(!hasPython)("keeps published bytes and missing-track metadata after a late upload and failed rerender", async () => {
    await processed();
    const track = await t.call(`/sessions/${t.sessionId}/tracks`, { recordingId: t.recordingId, kind: "audio", mimeType: "audio/webm;codecs=opus", startedAt: t.now() });
    expect(track.status).toBe(201);
    await t.db.query("UPDATE recordings SET revision = 1, published_waiting_tracks = $2 WHERE id = $1", [t.recordingId, JSON.stringify([{ display_name: "Guest", kind: "audio" }])]);
    await t.db.query("UPDATE tracks SET status = 'complete' WHERE recording_id = $1", [t.recordingId]);
    for (const state of ["queued", "processing"]) {
      await t.db.query("UPDATE recordings SET processing = $2 WHERE id = $1", [t.recordingId, state]);
      expect((await download()).status).toBe(409);
    }
    await t.db.query("UPDATE recordings SET processing = 'failed' WHERE id = $1", [t.recordingId]);
    const res = await download();
    expect(res.status).toBe(200);
    expect(decodeURIComponent(res.headers.get("content-disposition")!)).toContain("r1 - missing Guest");
    const entries = readZip(Buffer.from(await res.arrayBuffer()));
    expect(entries[0]!.text).toContain("- Guest's audio: its upload hadn't finished when these files were made");
    expect(entries).toContainEqual({ name: "Combined.mp4", size: 20, text: "combined video bytes" });
    expect(entries.map((entry) => entry.name)).toEqual(expect.arrayContaining(["Timeline.otio", "Timeline.fcpxml", "Timeline.rpp"]));
  });

  it("is refused until the recording has been processed", async () => {
    const res = await download();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("not_ready");
  });

  it("keeps people who aren't the host out, and deleted recordings gone", async () => {
    await processed();
    expect((await download("")).status).toBe(401);
    await expectOk(t.hostBrowser.del(`/studios/${t.studio.id}/recordings/${t.recordingId}`));
    expect((await download()).status).toBe(404);
  });

  // A real recording's video easily passes 4 GB, the classic zip limit. Streams 4.3 GB of
  // generated data through the zip writer (no memory or disk), so it takes a while: SLOW_TESTS=1.
  it.skipIf(!process.env.SLOW_TESTS)("handles files over 4 GB (ZIP64)", { timeout: 300_000 }, async () => {
    const size = Math.round(4.3 * 1024 ** 3);
    await t.db.query(
      `INSERT INTO outputs (id, recording_id, kind, file_name, content_type, storage_key, bytes)
       VALUES ('out_big', $1, 'combined', 'Combined.mp4', 'video/mp4', 'big', $2)`,
      [t.recordingId, size],
    );
    await t.db.query("UPDATE recordings SET processing = 'ready' WHERE id = $1", [t.recordingId]);
    const block = new Uint8Array(8 * 1024 * 1024);
    storage.openRead = async () => {
      let left = size;
      return new ReadableStream<Uint8Array>({
        pull(c) {
          const n = Math.min(block.length, left);
          left -= n;
          c.enqueue(n === block.length ? block : block.subarray(0, n));
          if (left === 0) c.close();
        },
      });
    };

    const res = await download();
    let total = 0;
    let tail = Buffer.alloc(0);
    const reader = res.body!.getReader();
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      total += r.value.length;
      tail = Buffer.concat([tail, Buffer.from(r.value)]).subarray(-200);
    }
    expect(total).toBe(Number(res.headers.get("content-length")));
    expect(total).toBeGreaterThan(size);
    // The ZIP64 end-of-central-directory record is there (signature PK\x06\x06).
    expect(tail.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06]))).toBe(true);
  });
});
