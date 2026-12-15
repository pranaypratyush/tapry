import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { currentCancelSignal, probeStreams, renderRecording } from "@tapry/worker";
import { execFileSync } from "node:child_process";
import { chunkStorageKey } from "@tapry/shared";
import type { DeferredGuestVideoWork } from "../src/server/processing";
import { guestVideoPolicy } from "../src/server/services";
import type { User } from "../src/server/auth";
import { JobRunner, scratchInstance, temporaryClaimRemovable, type JobRunnerOptions } from "../src/server/jobs";
import { expectOk, FakeStorage, setup, sha256 } from "./harness";

vi.mock("@tapry/worker", async (importOriginal) => {
  const worker = await importOriginal<typeof import("@tapry/worker")>();
  return { ...worker, renderRecording: vi.fn(worker.renderRecording), probeStreams: vi.fn(worker.probeStreams) };
});

describe("deferred guest video", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  let storage: FakeStorage;

  beforeEach(async () => {
    storage = new FakeStorage();
    t = await setup(storage);
  });
  afterEach(async () => {
    vi.resetAllMocks();
    await t?.db.close();
  });

  const standardRecipe: DeferredGuestVideoWork["recipe"] = {
    selection: { version: 1, mode: "full" }, videoQuality: "1080p", frameRate: "30", levelLoudness: true, applyFilters: true,
  };

  async function uploadSource(kind: "audio" | "video" | "mask", media: string | Buffer, token: string) {
    const mimeType = kind === "audio" ? "audio/webm;codecs=opus" : "video/webm;codecs=vp8";
    const { trackId } = (await expectOk(t.call(`/sessions/${t.sessionId}/tracks`, {
      recordingId: t.recordingId, kind, mimeType, startedAt: t.now(),
    }, token))).body;
    const rawKey = chunkStorageKey(t.sessionId, trackId, 0);
    const meta = { bytes: media.length, sha256: sha256(media) };
    const chunk = `/sessions/${t.sessionId}/tracks/${trackId}/chunks/0`;
    await expectOk(t.call(`${chunk}/upload-url`, { ...meta, mimeType }, token));
    storage.put(rawKey, media, mimeType);
    await expectOk(t.call(`${chunk}/commit`, { ...meta, startTs: t.now(), endTs: t.now() + 1000 }, token));
    t.tick(1000);
    await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${trackId}/complete`, { stoppedAt: t.now(), lastSeq: 0 }, token));
    return { trackId, rawKey };
  }

  async function published(
    media: string | Buffer = "original video", includeGuest = true,
    recipe: DeferredGuestVideoWork["recipe"] | null = standardRecipe,
  ) {
    const { trackId, rawKey } = await uploadSource("video", media, t.guest.token);
    await expectOk(t.client({ token: t.host.token }).post(`/sessions/${t.sessionId}/recordings/${t.recordingId}/stop`));

    // Seed an already published full revision. The retention tests use its persisted files.
    await t.db.query("DELETE FROM jobs WHERE recording_id = $1", [t.recordingId]);
    await t.db.query(`UPDATE recordings SET processing = 'ready', revision = 1, published_media_version = media_version,
                        processed_at = clock_timestamp(), processing_started_at = clock_timestamp(),
                        published_guest_video_recipe = $2 WHERE id = $1`, [t.recordingId, recipe]);
    for (const kind of includeGuest ? ["video", "combined"] : ["combined"]) {
      const key = `outputs/${t.sessionId}/${t.recordingId}/${kind}.mp4`;
      const data = `published ${kind}`;
      storage.put(key, data, "video/mp4");
      await t.db.query(
        `INSERT INTO outputs (id, recording_id, track_id, participant_id, kind, file_name, content_type, storage_key, bytes)
         VALUES ($1, $2, $3, $4, $1, $1 || '.mp4', 'video/mp4', $5, $6)`,
        [kind, t.recordingId, kind === "video" ? trackId : null, kind === "video" ? t.guest.participantId : null, key, data.length],
      );
    }
    return rawKey;
  }

  const owner = async (): Promise<User> => (await expectOk(t.hostBrowser.get("/auth/me"))).body.user;
  const enqueue = (host: User, revision = 1) =>
    t.services.processing.enqueueDeferredGuestVideo(host, t.studio.id, t.recordingId, revision, t.guest.participantId);
  const work = () => t.db.query(
    "SELECT expected_revision, guest_id, recipe, state FROM deferred_guest_video_work WHERE recording_id = $1",
    [t.recordingId],
  );

  it("persists at most one work record per recording, revision and guest", async () => {
    const insert = (revision: number) => t.db.query(
      `INSERT INTO deferred_guest_video_work (recording_id, expected_revision, guest_id, recipe)
       VALUES ($1, $2, $3, $4) RETURNING expected_revision, state`,
      [t.recordingId, revision, t.guest.participantId, { selection: { version: 1, mode: "full" } }],
    );

    expect(await insert(1)).toEqual([{ expected_revision: 1, state: "queued" }]);
    await expect(insert(1)).rejects.toMatchObject({ code: "23505" });
    expect(await insert(2)).toEqual([{ expected_revision: 2, state: "queued" }]);
  });

  it("deduplicates concurrent enqueue calls for a full published revision", async () => {
    await published();
    const host = await owner();
    const first = await Promise.all([enqueue(host), enqueue(host)]);
    const expected = {
      expected_revision: 1,
      guest_id: t.guest.participantId,
      recipe: { selection: { version: 1, mode: "full" }, videoQuality: "1080p", frameRate: "30", levelLoudness: true, applyFilters: true },
      state: "queued",
    };
    expect(first).toEqual([expected, expected]);
    expect(await work()).toEqual([expected]);
  });

  it("returns the saved recipe when the same work is requested after settings change", async () => {
    const savedRecipe: DeferredGuestVideoWork["recipe"] = {
      selection: { version: 1, mode: "combined-first" }, videoQuality: "720p", frameRate: "24", levelLoudness: false, applyFilters: true,
      deferredGuestIds: [t.guest.participantId],
    };
    await published(undefined, false, savedRecipe);
    const host = await owner();
    const first = await enqueue(host);
    expect(first.recipe).toEqual(savedRecipe);

    await expectOk(t.hostBrowser.patch(`/studios/${t.studio.id}`, { settings: { videoQuality: "1080p", frameRate: "30" } }));
    expect(await enqueue(host)).toEqual(first);
    expect(await work()).toEqual([first]);
  });

  it("takes the first deferred recipe from what actually published before settings changed", async () => {
    await published();
    await expectOk(t.hostBrowser.patch(`/studios/${t.studio.id}`, {
      settings: { videoQuality: "720p", frameRate: "24", levelLoudness: false },
    }));
    await expectOk(t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`, { filters: false }));
    vi.mocked(renderRecording).mockImplementationOnce(async ([track], opts) => {
      await expectOk(t.hostBrowser.patch(`/studios/${t.studio.id}`, {
        settings: { videoQuality: "1080p", frameRate: "30", levelLoudness: true },
      }));
      await t.db.query("UPDATE recordings SET apply_filters = true WHERE id = $1", [t.recordingId]);
      await mkdir(opts.workDir, { recursive: true });
      const path = join(opts.workDir, "rendered.mp4");
      await writeFile(path, "rendered revision");
      const metadata = { path, contentType: "video/mp4", durationMs: 1000 };
      return [
        { ...metadata, kind: "video", trackId: track!.trackId, participantId: track!.participantId, fileName: "Guest - video.mp4" },
        { ...metadata, kind: "combined", fileName: "Combined.mp4" },
      ];
    });

    await runner().drain();

    expect(vi.mocked(renderRecording)).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({
      videoQuality: "720p", frameRate: "24", loudness: null,
    }));
    const revision = await enqueue(await owner(), 2);
    expect(revision.recipe).toEqual({
      selection: { version: 1, mode: "full" }, videoQuality: "720p", frameRate: "24", levelLoudness: false, applyFilters: false,
    });
  });

  it("fails closed for a published revision without any saved recipe", async () => {
    await published(undefined, true, null);
    await expect(enqueue(await owner())).rejects.toMatchObject({ status: 409, code: "revision_recipe_unavailable" });
    expect(await work()).toEqual([]);
  });

  it("uses full exports when a published recipe has no selection", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true });
    const rawKey = await published();
    await t.db.query(
      "UPDATE recordings SET published_guest_video_recipe = published_guest_video_recipe - 'selection' WHERE id = $1",
      [t.recordingId],
    );

    const summary = await t.hostBrowser.get(`/recordings/${t.recordingId}`);
    expect.soft(summary.status).toBe(200);
    expect.soft(summary.body.deferredGuestVideos).toBeUndefined();
    const ownerUser = await owner();
    const archive = await t.services.processing.zipContents(ownerUser, t.studio.id, t.recordingId)
      .catch((error: unknown) => error);
    expect.soft(archive).toMatchObject({
      files: [expect.objectContaining({ name: "combined.mp4" }), expect.objectContaining({ name: "video.mp4" })],
      about: { missing: false, body: expect.stringContaining("Every recording that was made is in them.") },
    });
    const queued = await enqueue(ownerUser).catch((error: unknown) => error);
    expect.soft(queued).toMatchObject({ recipe: standardRecipe, state: "queued" });
    // A flag-off worker may purge past unclaimed deferred work. It must still validate the full exports.
    await schedulePurge();
    await runner().drain();
    expect(storage.objects.has(rawKey)).toBe(false);
  });

  it("discards newly saved outputs when shutdown interrupts publication of a full revision", async () => {
    await published();
    const publishedFiles = await outputs();
    await expectOk(t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`, { filters: false }));
    vi.mocked(renderRecording).mockImplementationOnce(async ([track], opts) => {
      await mkdir(opts.workDir, { recursive: true });
      const path = join(opts.workDir, "rendered.mp4");
      await writeFile(path, "new render");
      const metadata = { path, contentType: "video/mp4", durationMs: 1000 };
      return [
        { ...metadata, kind: "video", trackId: track!.trackId, participantId: track!.participantId, fileName: "Guest - video.mp4" },
        { ...metadata, kind: "combined", fileName: "Combined.mp4" },
      ];
    });
    const worker = runner();
    const uploadFrom = storage.uploadFrom.bind(storage);
    const uploaded: string[] = [];
    let shutdown: ReturnType<JobRunner["shutdown"]> | undefined;
    vi.spyOn(storage, "uploadFrom").mockImplementation(async (key, path, contentType) => {
      const bytes = await uploadFrom(key, path, contentType);
      uploaded.push(key);
      if (uploaded.length === 2) shutdown = worker.shutdown();
      return bytes;
    });

    await worker.drain();

    expect(uploaded).toHaveLength(2);
    await expect(shutdown).resolves.toEqual(expect.any(String));
    expect(uploaded.every((key) => !storage.objects.has(key))).toBe(true);
    expect(await outputs()).toEqual(publishedFiles);
    expect(publishedFiles.every(({ storage_key }) => storage.objects.has(storage_key))).toBe(true);
    expect(await t.db.query("SELECT revision FROM recordings WHERE id = $1", [t.recordingId])).toEqual([{ revision: 1 }]);
    expect(await t.db.query("SELECT status, attempts FROM jobs WHERE recording_id = $1", [t.recordingId]))
      .toEqual([{ status: "queued", attempts: 0 }]);
  });

  const requestPath = () => `/studios/${t.studio.id}/recordings/${t.recordingId}/guests/${t.guest.participantId}/video`;

  it("keeps the deferred video route unavailable by default", async () => {
    await published("original video", false, {
      ...standardRecipe, selection: combinedFirst, deferredGuestIds: [t.guest.participantId],
    });
    const summary = (await expectOk(t.hostBrowser.get(`/recordings/${t.recordingId}`))).body;
    expect(summary.deferredGuestVideos).toBeUndefined();
    expect(summary.guestVideoSourceCurrent).toBeUndefined();
    expect(guestVideoPolicy(t.services, await owner())).toBeNull();
    expect(await t.hostBrowser.post(requestPath(), { revision: 1 })).toMatchObject({ status: 404 });
    expect(await t.client().post(requestPath(), { revision: 1 })).toMatchObject({ status: 404 });
    expect(await work()).toEqual([]);
  });

  it("allows only the owner to register current guest work and refuses removed originals", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true, allowSignup: true });
    await published();
    const outsider = t.client();
    await expectOk(outsider.post("/auth/signup", { name: "Other", email: "other@example.com", password: "another correct horse" }));
    const request = (client: typeof t.hostBrowser, revision = 1) => client.post(requestPath(), { revision });

    expect(await request(t.client({ token: t.guest.token }))).toMatchObject({ status: 401 });
    expect(await request(outsider)).toMatchObject({ status: 404, body: { error: "recording_not_found" } });
    expect(await request(t.hostBrowser, 2)).toMatchObject({ status: 409, body: { error: "revision_changed" } });
    expect(await work()).toEqual([]);
    const pending = { revision: 1, guestId: t.guest.participantId, state: "queued" };
    expect(await request(t.hostBrowser)).toMatchObject({ status: 202, body: pending });
    expect((await request(t.hostBrowser)).body).toEqual(pending);
    expect(await work()).toHaveLength(1);

    await t.db.query("UPDATE recordings SET raw_deleted_at = now() WHERE id = $1", [t.recordingId]);
    expect(await request(t.hostBrowser)).toMatchObject({ status: 409, body: { error: "originals_removed" } });
    expect(await work()).toHaveLength(1);
  });

  it("rejects account editors, viewers and API keys from guest-video requests", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true });
    await published();
    const origin = { origin: "https://app.test" };
    for (const [role, error] of [["member", "forbidden"], ["viewer", "viewer"]] as const) {
      const { link } = (await expectOk(t.hostBrowser.post("/members/invites", {
        email: `${role}@example.com`, role,
      }, origin))).body;
      const client = t.client();
      const invite = new URL(link).pathname.split("/").at(-1);
      await expectOk(client.post(`/invites/${invite}`, { name: role, password: "another correct horse" }, origin));
      // Confirm that this is an account credential with access to the target studio.
      const studios = (await expectOk(client.get("/studios"))).body.studios;
      expect(studios).toEqual([expect.objectContaining({ id: t.studio.id })]);
      expect(await client.post(requestPath(), { revision: 1 }, origin)).toMatchObject({ status: 403, body: { error } });
    }
    const { key } = (await expectOk(t.hostBrowser.post("/keys", { name: "Guest integration" }, origin))).body;
    const apiKey = t.client({ token: key });
    expect(await apiKey.post(requestPath(), { revision: 1 }, origin)).toMatchObject({
      status: 403, body: { error: "not_for_keys" },
    });
    expect(await work()).toEqual([]);
  });

  const combinedFirst = { version: 1, mode: "combined-first" } as const;
  const full = { version: 1, mode: "full" } as const;
  const selectMode = (exportSelection: typeof combinedFirst | typeof full) =>
    t.hostBrowser.patch(`/studios/${t.studio.id}`, { settings: { exportSelection } });

  it("rejects explicit export selections while the server flag is off", async () => {
    expect(await selectMode(combinedFirst)).toMatchObject({ status: 409, body: { error: "deferred_guest_video_disabled" } });
    expect(await t.hostBrowser.post("/studios", { name: "Other show", settings: { exportSelection: combinedFirst } }))
      .toMatchObject({ status: 409, body: { error: "deferred_guest_video_disabled" } });
    expect(await selectMode(full)).toMatchObject({ status: 409, body: { error: "deferred_guest_video_disabled" } });
    const unchanged = await expectOk(t.hostBrowser.patch(`/studios/${t.studio.id}`, { settings: { frameRate: "25" } }));
    expect(unchanged.body.settings.exportSelection).toBeUndefined();
  });

  it("round-trips the versioned studio selection when enabled and rejects malformed versions", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true });
    expect((await expectOk(selectMode(combinedFirst))).body.settings.exportSelection).toEqual(combinedFirst);
    await expectOk(t.hostBrowser.patch(`/studios/${t.studio.id}`, { settings: { frameRate: "25" } }));
    expect((await expectOk(t.hostBrowser.get(`/studios/${t.studio.id}`))).body.settings.exportSelection).toEqual(combinedFirst);
    expect(await t.hostBrowser.patch(`/studios/${t.studio.id}`, { settings: { exportSelection: { version: 2, mode: "combined-first" } } }))
      .toMatchObject({ status: 400 });
  });

  it("refuses combined-first with immediate raw purge", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true, rawRetentionMs: 0 });
    expect(await selectMode(combinedFirst)).toMatchObject({ status: 409, body: { error: "immediate_raw_purge" } });
  });

  function mockMainRender() {
    vi.mocked(renderRecording).mockImplementation(async (tracks, opts) => {
      await mkdir(opts.workDir, { recursive: true });
      const path = join(opts.workDir, "revision.mp4");
      await writeFile(path, "rendered revision");
      const video = tracks.filter((track) => track.kind === "video").map((track) => ({
        path, kind: "video" as const, trackId: track.trackId, participantId: track.participantId,
        fileName: `${track.participantName} - video.mp4`, contentType: "video/mp4", durationMs: 1000,
      }));
      return [...video, { path, kind: "combined", fileName: "Combined.mp4", contentType: "video/mp4", durationMs: 1000 }];
    });
  }

  const studioPath = () => `/studios/${t.studio.id}`;
  const stopRecording = () =>
    expectOk(t.client({ token: t.host.token }).post(`/sessions/${t.sessionId}/recordings/${t.recordingId}/stop`));
  const savedRender = async () => (await t.db.query<{ queued_export_recipe: unknown }>(
    "SELECT queued_export_recipe FROM recordings WHERE id = $1", [t.recordingId],
  ))[0]!.queued_export_recipe;

  it.each(["legacy", "full"] as const)("keeps late uploads live for %s selection with the flag on", async (mode) => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true });
    await expectOk(t.hostBrowser.patch(studioPath(), {
      settings: { videoQuality: "720p", frameRate: "24", ...(mode === "full" && { exportSelection: full }) },
    }));
    await uploadSource("video", "guest camera", t.guest.token);
    await stopRecording();
    expect.soft(await savedRender()).toBeNull();
    mockMainRender();
    await deferredRunner().drain();

    await expectOk(t.hostBrowser.patch(studioPath(), { settings: { videoQuality: "1080p", frameRate: "30" } }));
    await uploadSource("video", "late host camera", t.host.token);
    expect.soft(await savedRender()).toBeNull();
    if (mode === "full") {
      // An older web process could have queued a full snapshot before upgrade.
      await t.db.query("UPDATE recordings SET queued_export_recipe = $2 WHERE id = $1", [
        t.recordingId, { settings: { exportSelection: full, videoQuality: "720p", frameRate: "24" }, applyFilters: false },
      ]);
    }
    await deferredRunner().drain();

    expect(vi.mocked(renderRecording)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(renderRecording).mock.calls.map(([, opts]) => [opts.videoQuality, opts.frameRate]))
      .toEqual([["720p", "24"], ["1080p", "30"]]);
    const summary = (await expectOk(t.hostBrowser.get(`/recordings/${t.recordingId}`))).body;
    expect(summary.revision).toBe(2);
    expect(summary.outputs).toContainEqual(expect.objectContaining({ fileName: "Guest - video.mp4" }));
  });

  it("keeps a queued combined-first recipe when a full render publishes with a rerun pending", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true });
    await expectOk(selectMode(full));
    await uploadSource("video", "guest camera", t.guest.token);
    await stopRecording();
    mockMainRender();
    const render = vi.mocked(renderRecording).getMockImplementation()!;
    let start!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(renderRecording).mockImplementationOnce(async (...args) => {
      start();
      await resume;
      return render(...args);
    });
    const draining = deferredRunner().drain();
    try {
      await Promise.race([started, draining.then(() => { throw new Error("Full render never entered the gate"); })]);
      await expectOk(t.hostBrowser.patch(studioPath(), {
        settings: { exportSelection: combinedFirst, videoQuality: "720p", frameRate: "24" },
      }));
      await expectOk(t.hostBrowser.post(`${studioPath()}/recordings/${t.recordingId}/process`, { filters: true }));
      expect(await savedRender()).toMatchObject({ settings: { exportSelection: combinedFirst, videoQuality: "720p" } });
      expect(await t.db.query("SELECT rerun_requested FROM recordings WHERE id = $1", [t.recordingId]))
        .toEqual([{ rerun_requested: true }]);
      await expectOk(t.hostBrowser.patch(studioPath(), { settings: { videoQuality: "1080p", frameRate: "30" } }));
    } finally {
      release();
      await draining;
    }

    expect(vi.mocked(renderRecording).mock.calls.map(([, opts]) => [opts.videoQuality, opts.frameRate]))
      .toEqual([["1080p", "30"], ["720p", "24"]]);
    const summary = (await expectOk(t.hostBrowser.get(`/recordings/${t.recordingId}`))).body;
    expect(summary).toMatchObject({
      revision: 2, deferredGuestVideos: [{ guestId: t.guest.participantId, state: "available" }],
    });
    expect(summary.outputs.map((output: { kind: string }) => output.kind)).toEqual(["combined"]);
  });

  it("inherits the published full selection when a late upload follows studio opt-in", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true });
    await expectOk(selectMode(full));
    await uploadSource("video", "guest camera", t.guest.token);
    await stopRecording();
    mockMainRender();
    const worker = deferredRunner();
    await worker.drain();
    const summaryPath = `/recordings/${t.recordingId}`;
    const first = (await expectOk(t.hostBrowser.get(summaryPath))).body;
    expect(first.revision).toBe(1);
    expect(first.outputs).toContainEqual(expect.objectContaining({ fileName: "Guest - video.mp4" }));

    await expectOk(selectMode(combinedFirst));
    await uploadSource("video", "late host camera", t.host.token);
    expect.soft(await savedRender()).toBeNull();
    await worker.drain();

    const next = (await expectOk(t.hostBrowser.get(summaryPath))).body;
    expect(next.revision).toBe(2);
    expect(next.outputs).toContainEqual(expect.objectContaining({ fileName: "Guest - video.mp4" }));
    expect(next.deferredGuestVideos).toBeUndefined();
    expect(await t.db.query("SELECT published_guest_video_recipe->'selection' AS selection FROM recordings WHERE id = $1", [t.recordingId]))
      .toEqual([{ selection: full }]);
  });

  it("isolates flag-off enqueues and late renders from combined-first settings and saved recipes", async () => {
    // A studio can still have the opt-in stored after the web flag is turned off.
    await t.db.query(
      "UPDATE studios SET settings = settings || $2::jsonb WHERE id = $1",
      [t.studio.id, { exportSelection: combinedFirst }],
    );
    await expectOk(t.hostBrowser.patch(studioPath(), { settings: { videoQuality: "720p", frameRate: "24" } }));
    await uploadSource("video", "guest camera", t.guest.token);
    await stopRecording();
    expect.soft(await savedRender()).toBeNull();
    mockMainRender();
    await runner().drain();

    await expectOk(t.hostBrowser.patch(studioPath(), { settings: { videoQuality: "1080p", frameRate: "30" } }));
    await uploadSource("video", "late host camera", t.host.token);
    expect.soft(await savedRender()).toBeNull();
    // Simulate a snapshot queued by an enabled web process before this worker was disabled.
    await t.db.query("UPDATE recordings SET queued_export_recipe = $2 WHERE id = $1", [
      t.recordingId, { settings: { exportSelection: combinedFirst, videoQuality: "720p", frameRate: "24" }, applyFilters: false },
    ]);
    await runner().drain();

    expect(vi.mocked(renderRecording)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(renderRecording).mock.calls.map(([, opts]) => [opts.videoQuality, opts.frameRate]))
      .toEqual([["720p", "24"], ["1080p", "30"]]);
    const summary = (await expectOk(t.hostBrowser.get(`/recordings/${t.recordingId}`))).body;
    expect(summary.revision).toBe(2);
    expect(summary.outputs).toContainEqual(expect.objectContaining({ fileName: "Guest - video.mp4" }));
    expect(summary.deferredGuestVideos).toBeUndefined();
    expect(await savedRender()).toBeNull();
  });

  it("keeps opt-in, deferred summary data and UI policy behind owner access", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true });
    await published("original video", false, {
      ...standardRecipe, selection: combinedFirst, deferredGuestIds: [t.guest.participantId],
    });
    const summaryPath = `/recordings/${t.recordingId}`;
    const origin = { origin: "https://app.test" };
    expect(guestVideoPolicy(t.services, await owner())).not.toBeNull();
    expect((await expectOk(t.hostBrowser.get(summaryPath))).body.deferredGuestVideos)
      .toEqual([expect.objectContaining({ guestId: t.guest.participantId, state: "available" })]);
    for (const role of ["member", "viewer"] as const) {
      const { link } = (await expectOk(t.hostBrowser.post("/members/invites", { email: `${role}@example.com`, role }, origin))).body;
      const client = t.client();
      const invite = new URL(link).pathname.split("/").at(-1);
      await expectOk(client.post(`/invites/${invite}`, { name: role, password: "another correct horse" }, origin));
      const user = (await expectOk(client.get("/auth/me"))).body.user as User;
      expect(user.accountId).toBe((await owner()).accountId);
      expect.soft(guestVideoPolicy(t.services, user)).toBeNull();
      const summary = (await expectOk(client.get(summaryPath))).body;
      expect.soft(summary.deferredGuestVideos).toBeUndefined();
      expect.soft(summary.guestVideoSourceCurrent).toBeUndefined();
      if (role === "member") {
        await expectOk(client.patch(studioPath(), { settings: { frameRate: "25" } }, origin));
      }
      expect.soft(await client.patch(studioPath(), { settings: { exportSelection: combinedFirst } }, origin))
        .toMatchObject({ status: 403 });
    }
    const { key } = (await expectOk(t.hostBrowser.post("/keys", { name: "Export integration" }, origin))).body;
    const apiKey = t.client({ token: key });
    await expectOk(apiKey.patch(studioPath(), { settings: { frameRate: "25" } }, origin));
    expect.soft(await apiKey.patch(studioPath(), { settings: { exportSelection: combinedFirst } }, origin))
      .toMatchObject({ status: 403, body: { error: "forbidden" } });
    expect((await expectOk(t.hostBrowser.get(studioPath()))).body.settings.exportSelection).toBeUndefined();
    await expectOk(selectMode(combinedFirst));
  });

  it("publishes a full export if an enabled worker has immediate raw purge", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true });
    await expectOk(selectMode(combinedFirst));
    await uploadSource("video", "guest camera", t.guest.token);
    await stopRecording();
    expect(await savedRender()).toMatchObject({ settings: { exportSelection: combinedFirst } });
    mockMainRender();
    await deferredRunner({ rawRetentionMs: 0 }).drain();

    const summary = (await expectOk(t.hostBrowser.get(`/recordings/${t.recordingId}`))).body;
    expect(summary.outputs).toContainEqual(expect.objectContaining({ fileName: "Guest - video.mp4" }));
    expect(summary.deferredGuestVideos).toBeUndefined();
  });

  it("refuses a guest with a camera track outside the published deferred list", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true });
    await published("original video", false, { ...standardRecipe, selection: combinedFirst, deferredGuestIds: [] });

    expect(await t.hostBrowser.post(requestPath(), { revision: 1 }))
      .toMatchObject({ status: 404, body: { error: "guest_video_not_found" } });
    expect(await work()).toEqual([]);
  });

  it("publishes the queued combined-first recipe, then makes the guest video on owner request", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true });
    await expectOk(t.hostBrowser.patch(`/studios/${t.studio.id}`, {
      settings: { exportSelection: combinedFirst, videoQuality: "720p", frameRate: "24", audioFormat: "flac" },
    }));
    await uploadSource("video", "host video", t.host.token);
    await uploadSource("audio", "guest microphone", t.guest.token);
    await uploadSource("video", "guest camera", t.guest.token);
    await expectOk(t.client({ token: t.host.token }).post(`/sessions/${t.sessionId}/recordings/${t.recordingId}/stop`));

    // Simulate a settings change while queued. The render and its deferred output still
    // use the configuration from the original queue transaction.
    await expectOk(t.hostBrowser.patch(`/studios/${t.studio.id}`, {
      settings: { exportSelection: full, videoQuality: "1080p", frameRate: "30", deleteAfterDays: 1 },
    }));
    vi.mocked(renderRecording).mockImplementation(async (tracks, opts) => {
      await mkdir(opts.workDir, { recursive: true });
      const path = join(opts.workDir, "rendered");
      await writeFile(path, "rendered media");
      const media = tracks.map((track) => ({
        path, kind: track.kind, participantId: track.participantId, trackId: track.trackId, durationMs: 1000,
        contentType: track.kind === "audio" ? "audio/flac" : "video/mp4",
        fileName: `${track.participantName} - ${track.kind}.${track.kind === "audio" ? "flac" : "mp4"}`,
      }));
      return [...media, { path, kind: "combined", durationMs: 1000, fileName: "Combined.mp4", contentType: "video/mp4" }];
    });

    await deferredRunner().drain();

    expect(vi.mocked(renderRecording)).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({
      videoQuality: "720p", frameRate: "24", audioFormat: "flac",
    }));
    const summaryPath = `/recordings/${t.recordingId}`;
    const summary = (await expectOk(t.hostBrowser.get(summaryPath))).body;
    expect(summary.processing).toBe("ready");
    expect(summary.outputs.map((out: { fileName: string }) => out.fileName)).toEqual(["Combined.mp4", "Host - video.mp4", "Guest - audio.flac"]);
    expect(summary.deferredGuestVideos).toEqual([{ guestId: t.guest.participantId, name: "Guest", state: "available" }]);
    expect.soft(summary.keepUntil).toEqual(expect.any(Number));
    const beforeZip = await zip();
    expect(beforeZip.includes(Buffer.from("Guest - video.mp4"))).toBe(false);
    expect.soft(beforeZip.toString().includes("Separate guest videos omitted for Guest.")).toBe(true);
    expect(beforeZip.toString()).not.toContain("Every recording that was made is in them.");

    // A later upload triggers a new publication, still using the queued recipe.
    await uploadSource("audio", "late host microphone", t.host.token);
    await deferredRunner().drain();
    expect(vi.mocked(renderRecording)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(renderRecording).mock.calls[1]![1]).toMatchObject({ videoQuality: "720p", frameRate: "24", audioFormat: "flac" });
    const updated = (await expectOk(t.hostBrowser.get(summaryPath))).body;
    expect(updated).toMatchObject({ revision: 2, deferredGuestVideos: summary.deferredGuestVideos });
    expect(updated.outputs.map((out: { fileName: string }) => out.fileName))
      .toEqual(["Combined.mp4", "Host - audio.flac", "Host - video.mp4", "Guest - audio.flac"]);

    expect(await t.hostBrowser.post(requestPath(), { revision: 2 })).toMatchObject({ status: 202, body: { state: "queued" } });
    stagedRender();
    await deferredRunner().drain();

    expect(vi.mocked(renderRecording).mock.calls[2]![1]).toMatchObject({ guestVideoOnly: true, videoQuality: "720p", frameRate: "24" });
    const ready = (await expectOk(t.hostBrowser.get(summaryPath))).body;
    expect(ready.deferredGuestVideos).toEqual([{ guestId: t.guest.participantId, name: "Guest", state: "ready", outputId: expect.any(String) }]);
    const afterZip = await zip();
    expect(afterZip.includes(Buffer.from("Guest - video.mp4"))).toBe(true);
    expect(afterZip.toString()).not.toContain("Separate guest videos omitted for Guest.");
    expect(afterZip.toString()).toContain("Every recording that was made is in them.");
  });

  it("applies the existing raw-retention job to a verified combined-first revision", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true, rawRetentionMs: 86_400_000 });
    const rawKey = await published("original video", false, {
      ...standardRecipe, selection: combinedFirst, deferredGuestIds: [t.guest.participantId],
    });
    const before = await outputs();
    await schedulePurge();

    await deferredRunner({ rawRetentionMs: 86_400_000 }).drain();

    expect(storage.objects.has(rawKey)).toBe(false);
    expect(await rawRemoved()).not.toBeNull();
    expect(await outputs()).toEqual(before);
    expect(before.every((file) => storage.objects.has(file.storage_key))).toBe(true);
    expect(await t.hostBrowser.post(requestPath(), { revision: 1 }))
      .toMatchObject({ status: 409, body: { error: "originals_removed" } });
  });

  it("retries a failed guest video against the same recipe only when asked", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true });
    await published("original video", false);
    await expectOk(t.hostBrowser.post(requestPath(), { revision: 1 }));
    vi.mocked(renderRecording).mockRejectedValueOnce(new Error("transient render failure"));
    await deferredRunner({ maxAttempts: 1 }).drain();
    const [failed] = await work();
    expect(failed).toMatchObject({ state: "failed" });
    expect(await t.hostBrowser.post(requestPath(), { revision: 1 })).toMatchObject({ status: 202, body: { state: "failed" } });

    expect(await t.hostBrowser.post(requestPath(), { revision: 1, retry: true })).toMatchObject({ status: 202, body: { state: "queued" } });
    expect(await work()).toEqual([{ ...failed, state: "queued" }]);
    stagedRender();
    await deferredRunner({ maxAttempts: 1 }).drain();
    expect(await work()).toEqual([{ ...failed, state: "done" }]);
    expect((await expectOk(t.hostBrowser.get("/activity"))).body.activity)
      .toContainEqual(expect.objectContaining({ action: "Requested a guest video" }));
  });

  it("refuses deferred requests while newer uploads are outside the published revision", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true });
    await published("original video", false);
    await t.db.query("UPDATE recordings SET media_version = media_version + 1 WHERE id = $1", [t.recordingId]);

    expect(await t.hostBrowser.post(requestPath(), { revision: 1 }))
      .toMatchObject({ status: 409, body: { error: "revision_changed" } });
    expect(await work()).toEqual([]);
  });

  const schedulePurge = () => t.db.query(
    "INSERT INTO jobs (id, type, recording_id) VALUES ('job_raw', 'purge_raw', $1)", [t.recordingId],
  );
  const runner = (opts: Partial<JobRunnerOptions> = {}) =>
    new JobRunner(t.db, storage, { ffmpeg: "ffmpeg", ffprobe: "ffprobe", ...opts });
  const rawRemoved = async () => (await t.db.query<{ raw_deleted_at: Date | null }>(
    "SELECT raw_deleted_at FROM recordings WHERE id = $1", [t.recordingId],
  ))[0]!.raw_deleted_at;

  it("purges originals behind queued work when the worker flag is off", async () => {
    const rawKey = await published();
    await enqueue(await owner());
    await schedulePurge();

    await runner().drain();

    expect(await rawRemoved()).not.toBeNull();
    expect(storage.objects.has(rawKey)).toBe(false);
    expect(await work()).toEqual([expect.objectContaining({ state: "stale" })]);
  });

  it("a flag-off worker still defers purge while a deferred claim has a live lease", async () => {
    const rawKey = await published();
    await enqueue(await owner());
    await t.db.query(`UPDATE deferred_guest_video_work SET state = 'running', attempts = 1,
                         locked_until = now() + interval '1 minute' WHERE recording_id = $1`, [t.recordingId]);
    await schedulePurge();

    await runner().drain();

    expect(await rawRemoved()).toBeNull();
    expect(storage.objects.has(rawKey)).toBe(true);
    expect(await work()).toEqual([expect.objectContaining({ state: "running" })]);
    await t.db.query("UPDATE deferred_guest_video_work SET locked_until = now() - interval '1 second' WHERE recording_id = $1", [t.recordingId]);
    await t.db.query("UPDATE jobs SET run_after = now() WHERE id = 'job_raw'");

    await runner().drain();

    expect(await rawRemoved()).not.toBeNull();
    expect(storage.objects.has(rawKey)).toBe(false);
    expect(await work()).toEqual([expect.objectContaining({ state: "stale" })]);
  });

  it("defers raw purge if enqueue wins during published-file verification", async () => {
    const rawKey = await published();
    const host = await owner();
    await schedulePurge();
    const head = storage.head.bind(storage);
    vi.spyOn(storage, "head").mockImplementationOnce(async (key) => {
      await enqueue(host);
      return head(key);
    });

    await runner({ deferredGuestVideo: true }).drain();

    expect(await work()).toEqual([expect.objectContaining({ state: "done" })]);
    expect(await rawRemoved()).toBeNull();
    expect(storage.objects.has(rawKey)).toBe(true);
    expect(await t.db.query("SELECT status FROM jobs WHERE id = 'job_raw'")).toEqual([{ status: "queued" }]);

    // When this work is terminal, the rescheduled purge can verify and remove the originals.
    await t.db.query("UPDATE jobs SET run_after = now() WHERE id = 'job_raw'");
    await runner().drain();
    expect(await rawRemoved()).not.toBeNull();
    expect(storage.objects.has(rawKey)).toBe(false);
  });

  it("refuses enqueue if purge wins, even before the original object is physically deleted", async () => {
    const rawKey = await published();
    const host = await owner();
    await schedulePurge();
    const remove = storage.deletePrefix.bind(storage);
    let request: unknown;
    let stillStored = false;
    vi.spyOn(storage, "deletePrefix").mockImplementationOnce(async (prefix) => {
      stillStored = storage.objects.has(rawKey);
      request = await enqueue(host).catch((err: unknown) => err);
      return remove(prefix);
    });

    await runner().drain();

    expect(stillStored).toBe(true);
    expect(request).toMatchObject({ status: 409, code: "originals_removed" });
    expect(await work()).toEqual([]);
    expect(await rawRemoved()).not.toBeNull();
    expect(storage.objects.has(rawKey)).toBe(false);
  });

  it("marks active work stale when a new revision publishes", async () => {
    const worker = await vi.importActual<typeof import("@tapry/worker")>("@tapry/worker");
    vi.mocked(renderRecording).mockImplementationOnce(worker.renderRecording);
    const media = execFileSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=160x90:r=12:d=1",
      "-c:v", "libvpx", "-f", "webm", "pipe:1",
    ]);
    await published(media);
    const host = await owner();
    await enqueue(host);
    await t.db.query("UPDATE deferred_guest_video_work SET state = 'running' WHERE recording_id = $1", [t.recordingId]);
    await expectOk(t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`));

    await runner().drain();

    expect(await t.db.query("SELECT revision FROM recordings WHERE id = $1", [t.recordingId])).toEqual([{ revision: 2 }]);
    expect(await work()).toEqual([expect.objectContaining({ expected_revision: 1, state: "stale" })]);
    await expect(enqueue(host)).rejects.toMatchObject({ status: 409, code: "revision_changed" });
    await expect(enqueue(host, 2)).resolves.toMatchObject({ expected_revision: 2, state: "queued" });
  });

  it("marks a mismatched work record stale and refuses its publication callback", async () => {
    await published();
    await enqueue(await owner());
    await t.db.query("UPDATE deferred_guest_video_work SET state = 'running' WHERE recording_id = $1", [t.recordingId]);
    await t.db.query("UPDATE recordings SET revision = 2 WHERE id = $1", [t.recordingId]);
    const publish = vi.fn(async () => {});

    expect(await runner().publishDeferredGuestVideo(t.recordingId, 1, t.guest.participantId, publish, 0)).toBe(false);
    expect(publish).not.toHaveBeenCalled();
    expect(await work()).toEqual([expect.objectContaining({ expected_revision: 1, state: "stale" })]);
  });

  const candidate = "deferred guest video bytes";
  const stagedRender = () => {
    vi.mocked(probeStreams).mockResolvedValue(["video"]);
    vi.mocked(renderRecording).mockImplementation(async (tracks, opts) => {
      const track = tracks.find((item) => item.kind === "video")!;
      await mkdir(opts.workDir, { recursive: true });
      const path = join(opts.workDir, "guest.mp4");
      await writeFile(path, candidate);
      return [{
        path, kind: "video", participantId: track.participantId, trackId: track.trackId,
        durationMs: 1000, contentType: "video/mp4", fileName: "Guest - video.mp4",
      }];
    });
  };
  const deferredRunner = (opts: Partial<JobRunnerOptions> = {}) => runner({ deferredGuestVideo: true, ...opts });
  const outputs = () => t.db.query<{ id: string; kind: string; storage_key: string }>(
    "SELECT id, kind, storage_key FROM outputs WHERE recording_id = $1 ORDER BY id", [t.recordingId],
  );
  async function zip() {
    const cookie = [...t.hostBrowser.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const response = await t.fetchFor()(`https://app.test/api/studios/${t.studio.id}/recordings/${t.recordingId}/zip`, {
      headers: { host: "app.test", cookie },
    });
    expect(response.status).toBe(200);
    return Buffer.from(await response.arrayBuffer());
  }

  it("claims work, keeps its recipe across a retry and exposes only committed files in ZIP", async () => {
    for (const kind of ["audio", "video", "mask"] as const) {
      await uploadSource(kind, `host ${kind}`, t.host.token);
    }
    const guestRaw = await published("original video", false);
    const downloads = vi.spyOn(storage, "downloadTo");
    await enqueue(await owner());
    vi.mocked(renderRecording).mockRejectedValueOnce(new Error("temporary encoder failure"));

    await deferredRunner().drain();

    expect(vi.mocked(renderRecording)).toHaveBeenCalledTimes(1);
    expect(await work()).toEqual([expect.objectContaining({ state: "queued" })]);
    await expectOk(t.hostBrowser.patch(`/studios/${t.studio.id}`, { settings: { videoQuality: "720p", frameRate: "24" } }));
    await t.db.query("UPDATE deferred_guest_video_work SET run_after = now() WHERE recording_id = $1", [t.recordingId]);
    stagedRender();
    const head = storage.head.bind(storage);
    let zipWhileStaged: Buffer | undefined;
    let manifestWhileStaged: Awaited<ReturnType<typeof outputs>> | undefined;
    let stateWhileStaged: unknown;
    vi.spyOn(storage, "head").mockImplementationOnce(async (key) => {
      expect(storage.objects.get(key)?.data.toString()).toBe(candidate);
      stateWhileStaged = await work();
      manifestWhileStaged = await outputs();
      zipWhileStaged = await zip();
      return head(key);
    });

    await deferredRunner().drain();

    const [inputs, options] = vi.mocked(renderRecording).mock.calls[1]!;
    expect(inputs.map((input) => input.participantId)).toEqual([t.guest.participantId]);
    expect(downloads.mock.calls.map(([key]) => key)).toEqual([guestRaw, guestRaw]);
    expect(options).toMatchObject({ videoQuality: "1080p", frameRate: "30", guestVideoOnly: true });
    expect(stateWhileStaged).toEqual([expect.objectContaining({ state: "running" })]);
    expect(manifestWhileStaged?.map((o) => o.kind)).toEqual(["combined"]);
    expect(zipWhileStaged?.includes(Buffer.from(candidate))).toBe(false);
    expect(await work()).toEqual([expect.objectContaining({ state: "done" })]);
    expect((await zip()).includes(Buffer.from(candidate))).toBe(true);
    expect((await outputs()).map((o) => o.kind)).toEqual(["combined", "video"]);
    await deferredRunner().drain();
    expect(vi.mocked(renderRecording)).toHaveBeenCalledTimes(2);
  });

  it("retains a deferred output after an ambiguous publication commit", async () => {
    await published("original video", false);
    await enqueue(await owner());
    stagedRender();
    const transaction = t.db.transaction.bind(t.db), query = t.db.query.bind(t.db);
    let publishing = false, ambiguous = false;
    const txSpy = vi.spyOn(t.db, "transaction").mockImplementation((fn) => transaction(async (tx) => {
      const original = tx.query.bind(tx);
      tx.query = ((sql: string, ...args: unknown[]) => {
        if (sql.includes("INSERT INTO outputs")) publishing = true;
        return original(sql, ...args as [unknown[]]);
      }) as typeof tx.query;
      return fn(tx);
    }).then((value) => { if (publishing && !ambiguous) { ambiguous = true; throw new Error("commit reply lost"); } return value; }));
    const querySpy = vi.spyOn(t.db, "query").mockImplementation(((sql: string, ...args: unknown[]) => {
      if (ambiguous && sql.includes("SELECT 1 FROM outputs WHERE recording_id")) return Promise.resolve([]);
      return query(sql, ...args as [unknown[]]);
    }) as typeof t.db.query);
    await deferredRunner({ maxAttempts: 1 }).drain();
    txSpy.mockRestore(); querySpy.mockRestore();
    expect(ambiguous).toBe(true);
    const video = (await outputs()).find((item) => item.kind === "video")!;
    expect(video).toBeDefined();
    expect(storage.objects.get(video.storage_key)?.data.toString()).toBe(candidate);
    expect(await t.db.query("SELECT run_after > now() AS delayed FROM deferred_guest_video_cleanup WHERE storage_key = $1", [video.storage_key])).toEqual([{ delayed: true }]);
    await t.db.query("UPDATE deferred_guest_video_cleanup SET run_after = now() - interval '1 second' WHERE storage_key = $1", [video.storage_key]);
    await deferredRunner().drain();
    expect(storage.objects.get(video.storage_key)?.data.toString()).toBe(candidate);
  });

  it("sweeps expired deferred keys only when absent from the manifest", async () => {
    await published("original video", true);
    const publishedKey = (await outputs()).find((row) => row.kind === "video")!.storage_key;
    const orphan = `outputs/${t.sessionId}/${t.recordingId}/orphan.mp4`;
    storage.put(orphan, "unpublished");
    for (const key of [publishedKey, orphan]) await t.db.query(
      "INSERT INTO deferred_guest_video_cleanup (storage_key, recording_id, run_after) VALUES ($1, $2, now() + interval '1 hour')", [key, t.recordingId]);
    await deferredRunner().drain();
    expect(storage.objects.has(publishedKey)).toBe(true);
    expect(storage.objects.has(orphan)).toBe(true);
    await t.db.query("UPDATE deferred_guest_video_cleanup SET run_after = now() - interval '1 second' WHERE recording_id = $1", [t.recordingId]);
    await deferredRunner().drain();
    expect(storage.objects.has(publishedKey)).toBe(true);
    expect(storage.objects.has(orphan)).toBe(false);
    expect(await t.db.query("SELECT storage_key FROM deferred_guest_video_cleanup WHERE recording_id = $1", [t.recordingId])).toEqual([]);
  });

  it("fails at the attempt bound and cleans a staged object that fails size validation", async () => {
    await published("original video", false);
    const before = await outputs();
    await enqueue(await owner());
    stagedRender();
    const upload = storage.uploadFrom.bind(storage);
    let stagedKey: string | undefined;
    vi.spyOn(storage, "uploadFrom").mockImplementationOnce(async (key, path, type) => {
      stagedKey = key;
      const bytes = await upload(key, path, type);
      storage.put(key, "truncated", type);
      return bytes;
    });

    await deferredRunner({ maxAttempts: 1 }).drain();
    await deferredRunner({ maxAttempts: 1 }).drain();

    expect(stagedKey).toBeDefined();
    expect(storage.objects.has(stagedKey!)).toBe(false);
    expect(await work()).toEqual([expect.objectContaining({ state: "failed" })]);
    expect(await outputs()).toEqual(before);
    expect(vi.mocked(renderRecording)).toHaveBeenCalledTimes(1);
  });

  it("recovers an expired claim and removes the staged object left by a crashed runner", async () => {
    await published("original video", false);
    await enqueue(await owner());
    const orphan = `outputs/${t.sessionId}/${t.recordingId}/out_abandoned.mp4`;
    storage.put(orphan, "abandoned bytes");
    await t.db.query(
      `UPDATE deferred_guest_video_work SET state = 'running', attempts = 1,
       locked_until = now() - interval '1 minute', staged_key = $2 WHERE recording_id = $1`,
      [t.recordingId, orphan],
    );
    stagedRender();

    await deferredRunner().drain();

    expect(storage.objects.has(orphan)).toBe(false);
    expect(await work()).toEqual([expect.objectContaining({ state: "done" })]);
    expect(await t.db.query("SELECT attempts FROM deferred_guest_video_work WHERE recording_id = $1", [t.recordingId]))
      .toEqual([{ attempts: 2 }]);
  });

  it("cleans only the staged guest file when a new revision wins before publication", async () => {
    await published("original video", false);
    await enqueue(await owner());
    const prior = await outputs();
    stagedRender();
    const head = storage.head.bind(storage);
    let stagedKey: string | undefined;
    vi.spyOn(storage, "head").mockImplementationOnce(async (key) => {
      stagedKey = key;
      await t.db.query("UPDATE recordings SET revision = 2 WHERE id = $1", [t.recordingId]);
      return head(key);
    });

    await deferredRunner().drain();

    expect(stagedKey).toBeDefined();
    expect(storage.objects.has(stagedKey!)).toBe(false);
    expect(await work()).toEqual([expect.objectContaining({ state: "stale" })]);
    expect(await outputs()).toEqual(prior);
    expect(storage.objects.has(prior[0]!.storage_key)).toBe(true);
  });

  it("keeps a superseded upload tracked until its runner can discard it", async () => {
    await published("original video", false);
    await enqueue(await owner());
    stagedRender();
    const upload = storage.uploadFrom.bind(storage);
    let stagedWhileUploading = false;
    let stagedKey: string | undefined;
    vi.spyOn(storage, "uploadFrom").mockImplementationOnce(async (key, path, type) => {
      stagedKey = key;
      const size = await upload(key, path, type);
      await t.db.query("UPDATE recordings SET revision = 2 WHERE id = $1", [t.recordingId]);
      await deferredRunner().publishDeferredGuestVideo(t.recordingId, 1, t.guest.participantId, async () => {
        throw new Error("Superseded work reached publication");
      }, 1);
      await deferredRunner().drain();
      stagedWhileUploading = storage.objects.has(key);
      return size;
    });

    await deferredRunner().drain();

    expect(stagedWhileUploading).toBe(true);
    expect(stagedKey).toBeDefined();
    expect(storage.objects.has(stagedKey!)).toBe(false);
    expect(await work()).toEqual([expect.objectContaining({ state: "stale" })]);
    expect((await outputs()).map((o) => o.kind)).toEqual(["combined"]);
  });

  it("preserves both videos in ZIP when a published file has the same name", async () => {
    await published("original video", false);
    const existing = `outputs/${t.sessionId}/${t.recordingId}/out_other_guest.mp4`;
    const otherData = "other guest's published video";
    storage.put(existing, otherData, "video/mp4");
    await t.db.query(
      `INSERT INTO outputs (id, recording_id, participant_id, kind, file_name, content_type, storage_key, bytes)
       VALUES ('out_other_guest', $1, $2, 'video', 'Guest - video.mp4', 'video/mp4', $3, $4)`,
      [t.recordingId, t.host.participantId, existing, otherData.length],
    );
    await enqueue(await owner());
    stagedRender();

    await deferredRunner().drain();

    expect(await t.db.query("SELECT file_name FROM outputs WHERE recording_id = $1 AND kind = 'video' ORDER BY file_name",
      [t.recordingId])).toEqual([{ file_name: "Guest (2) - video.mp4" }, { file_name: "Guest - video.mp4" }]);
    const archive = await zip();
    expect(archive.includes(Buffer.from(candidate))).toBe(true);
    expect(archive.includes(Buffer.from(otherData))).toBe(true);
  });

  it("refuses an expired attempt after a replacement claim and publishes exactly once", async () => {
    await published("original video", false);
    await enqueue(await owner());
    stagedRender();
    const head = storage.head.bind(storage);
    let ready!: () => void;
    let release!: () => void;
    const replacementStaged = new Promise<void>((resolve) => { ready = resolve; });
    const resumeReplacement = new Promise<void>((resolve) => { release = resolve; });
    let replacement: Promise<void> | undefined;
    let oldKey: string | undefined;
    vi.spyOn(storage, "head")
      .mockImplementationOnce(async (key) => {
        oldKey = key;
        const verified = await head(key);
        await t.db.query("UPDATE deferred_guest_video_work SET locked_until = now() - interval '1 second' WHERE recording_id = $1", [t.recordingId]);
        replacement = deferredRunner().drain();
        await Promise.race([
          replacementStaged,
          replacement.then(() => { throw new Error("Replacement exited before validating its candidate"); }),
        ]);
        return verified;
      })
      .mockImplementationOnce(async (key) => {
        ready();
        await resumeReplacement;
        return head(key);
      });

    try {
      await deferredRunner().drain();
      expect(replacement).toBeDefined();
      expect((await outputs()).map((o) => o.kind)).toEqual(["combined"]);
      expect(await work()).toEqual([expect.objectContaining({ state: "running" })]);
    } finally {
      release();
      await replacement;
    }

    expect(await work()).toEqual([expect.objectContaining({ state: "done" })]);
    expect((await outputs()).map((o) => o.kind)).toEqual(["combined", "video"]);
    expect(storage.objects.has(oldKey!)).toBe(false);
    expect(vi.mocked(renderRecording)).toHaveBeenCalledTimes(2);
  });

  const removeRecording = () => t.hostBrowser.del(`/studios/${t.studio.id}/recordings/${t.recordingId}`);

  it.each([
    { guard: "kind", kind: "screen", otherGuest: false, state: "done" },
    { guard: "participant", kind: "video", otherGuest: true, state: "done" },
    { guard: "done state", kind: "video", otherGuest: false, state: "queued" },
  ])("requires the $guard guard to delete a guest export", async ({ kind, otherGuest, state }) => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true });
    await published("original video", false, {
      ...standardRecipe, selection: combinedFirst, deferredGuestIds: [t.guest.participantId],
    });
    await expectOk(t.hostBrowser.post(requestPath(), { revision: 1 }));
    await t.db.query("UPDATE deferred_guest_video_work SET state = $1 WHERE recording_id = $2", [state, t.recordingId]);
    const key = `outputs/${t.sessionId}/${t.recordingId}/candidate.mp4`;
    storage.put(key, "candidate", "video/mp4");
    await t.db.query(
      `INSERT INTO outputs (id, recording_id, participant_id, kind, file_name, content_type, storage_key, bytes)
       VALUES ('candidate', $1, $2, $3, 'candidate.mp4', 'video/mp4', $4, 9)`,
      [t.recordingId, otherGuest ? t.host.participantId : t.guest.participantId, kind, key],
    );
    const files = await outputs();
    expect(await t.hostBrowser.patch(requestPath(), { revision: 1, action: "delete", outputId: "candidate" }))
      .toMatchObject({ status: 409, body: { error: "guest_video_changed" } });
    expect(await outputs()).toEqual(files);
    expect(await work()).toEqual([expect.objectContaining({ state })]);
  });

  it("scopes PATCH to the recording's studio and its owner", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true, allowSignup: true });
    await published("original video", false, {
      ...standardRecipe, selection: combinedFirst, deferredGuestIds: [t.guest.participantId],
    });
    await expectOk(t.hostBrowser.post(requestPath(), { revision: 1 }));
    const outsider = t.client();
    await expectOk(outsider.post("/auth/signup", { name: "Other", email: "other@example.com", password: "another correct horse" }));
    const member = t.client();
    const { link } = (await expectOk(t.hostBrowser.post("/members/invites", { email: "editor@example.com", role: "member" }))).body;
    await expectOk(member.post(`/invites/${new URL(link).pathname.split("/").at(-1)}`, { name: "Editor", password: "another correct horse" }));
    const otherStudio = (await expectOk(t.hostBrowser.post("/studios", { name: "Other studio" }))).body;
    const cancel = { revision: 1, action: "cancel" };
    expect(await member.patch(requestPath(), cancel)).toMatchObject({ status: 403, body: { error: "forbidden" } });
    expect(await outsider.patch(requestPath(), cancel)).toMatchObject({ status: 404, body: { error: "recording_not_found" } });
    const wrongStudio = requestPath().replace(`/studios/${t.studio.id}/`, `/studios/${otherStudio.id}/`);
    expect(await t.hostBrowser.patch(wrongStudio, cancel)).toMatchObject({ status: 404, body: { error: "recording_not_found" } });
    expect(await work()).toEqual([expect.objectContaining({ state: "queued" })]);
  });

  it("reports stopping only until the cancelled guest video's lease expires", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true });
    await published("original video", false, {
      ...standardRecipe, selection: combinedFirst, deferredGuestIds: [t.guest.participantId],
    });
    await expectOk(t.hostBrowser.post(requestPath(), { revision: 1 }));
    const state = async () => (await expectOk(t.hostBrowser.get(`/recordings/${t.recordingId}`))).body.deferredGuestVideos[0].state;
    const lease = (seconds: number) => t.db.query(
      "UPDATE deferred_guest_video_work SET locked_until = clock_timestamp() + $1 * interval '1 second'", [seconds],
    );
    await lease(300);
    expect(await state()).toBe("queued");
    await expectOk(t.hostBrowser.patch(requestPath(), { revision: 1, action: "cancel" }));
    expect(await state()).toBe("stopping");
    await lease(-1);
    expect(await state()).toBe("cancelled");
    await t.db.query("UPDATE deferred_guest_video_work SET locked_until = NULL");
    expect(await state()).toBe("cancelled");
  });

  it("cancels a running guest video before publication and allows an explicit new request", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true });
    const recipe = { ...standardRecipe, selection: combinedFirst, deferredGuestIds: [t.guest.participantId] };
    const rawKey = await published("original video", false, recipe);
    await expectOk(t.hostBrowser.post(requestPath(), { revision: 1 }));
    const cancel = { revision: 1, action: "cancel" };
    expect((await t.hostBrowser.patch(requestPath(), { ...cancel, revision: 2 })).status).toBe(409);
    stagedRender();
    const head = storage.head.bind(storage);
    let cancelled: number | undefined;
    let heldLease: unknown;
    let key: string | undefined;
    vi.spyOn(storage, "head").mockImplementationOnce(async (object) => {
      key = object;
      cancelled = (await t.hostBrowser.patch(requestPath(), cancel)).status;
      heldLease = await t.db.query("SELECT locked_until > clock_timestamp() AS live FROM deferred_guest_video_work");
      await schedulePurge();
      await runner().drain();
      return head(object);
    });
    await deferredRunner().drain();
    expect(cancelled).toBe(204);
    expect(heldLease).toEqual([{ live: true }]);
    expect(await rawRemoved()).toBeNull();
    expect(storage.objects.has(rawKey)).toBe(true);
    expect(await t.db.query("SELECT status FROM jobs WHERE id = 'job_raw'")).toEqual([{ status: "queued" }]);
    expect(await t.db.query("SELECT locked_until FROM deferred_guest_video_work")).toEqual([{ locked_until: null }]);
    expect(await work()).toEqual([expect.objectContaining({ state: "cancelled", recipe })]);
    expect((await outputs()).map((output) => output.kind)).toEqual(["combined"]);
    expect(key).toBeDefined();
    expect(storage.objects.has(key!)).toBe(false);
    await expectOk(t.hostBrowser.post(requestPath(), { revision: 1 }));
    expect(await work()).toEqual([expect.objectContaining({ state: "queued", recipe })]);
    await deferredRunner().drain();
    const first = (await outputs()).find((file) => file.kind === "video")!;
    const remove = { revision: 1, action: "delete", outputId: first.id };
    expect((await t.hostBrowser.patch(requestPath(), remove)).status).toBe(204);
    await expectOk(t.hostBrowser.post(requestPath(), { revision: 1 }));
    await deferredRunner().drain();
    const replacement = (await outputs()).find((file) => file.kind === "video");
    expect(replacement?.id).toBeTruthy();
    expect(replacement?.id).not.toBe(first.id);
    expect((await t.hostBrowser.patch(requestPath(), remove)).status).toBe(409);
    expect(await work()).toEqual([expect.objectContaining({ state: "done", recipe })]);
    const { activity } = (await expectOk(t.hostBrowser.get("/activity"))).body;
    for (const action of ["Cancelled a guest video", "Deleted a guest video"]) {
      expect(activity.filter((entry: { action: string }) => entry.action === action))
        .toEqual([expect.objectContaining({ who: (await owner()).name, target: "My Podcast, Recording 1" })]);
    }
  });

  it("deletes only the requested published guest export after expiry and keeps its siblings", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true });
    const recipe = { ...standardRecipe, selection: combinedFirst, deferredGuestIds: [t.guest.participantId] };
    await published("original video", false, recipe);
    await expectOk(t.hostBrowser.post(requestPath(), { revision: 1 }));
    stagedRender();
    await deferredRunner().drain();
    const files = await outputs();
    const video = files.find((file) => file.kind === "video")!;
    const action = { revision: 1, action: "delete", outputId: video.id };
    expect((await zip()).includes(Buffer.from("Guest - video.mp4"))).toBe(true);
    expect((await t.client().patch(requestPath(), action)).status).toBe(401);
    expect((await t.hostBrowser.patch(requestPath(), { ...action, outputId: "combined" })).status).toBe(409);
    await t.db.query("UPDATE recordings SET raw_deleted_at = now() WHERE id = $1", [t.recordingId]);
    expect((await t.hostBrowser.patch(requestPath(), action)).status).toBe(204);
    expect(await outputs()).toEqual(files.filter((file) => file.kind !== "video"));
    expect((await zip()).includes(Buffer.from("Guest - video.mp4"))).toBe(false);
    expect((await t.hostBrowser.get(`/studios/${t.studio.id}/recordings/${t.recordingId}/outputs/${video.id}`)).status).toBe(404);
    await deferredRunner().drain();
    expect(storage.objects.has(video.storage_key)).toBe(false);
    expect(storage.objects.has(files.find((file) => file.kind === "combined")!.storage_key)).toBe(true);
    expect((await t.hostBrowser.post(requestPath(), { revision: 1, retry: true })).status).toBe(409);
  });

  it("refuses to delete a legacy full export via the deferred controls", async () => {
    await t.db.close();
    t = await setup(storage, { deferredGuestVideo: true });
    await published("original video", true, null);
    expect((await t.hostBrowser.patch(requestPath(), { revision: 1, action: "delete", outputId: "video" })).status).toBe(409);
    expect((await outputs()).map((output) => output.kind)).toEqual(["combined", "video"]);
  });

  it("cannot publish a staged guest video after the recording is deleted", async () => {
    await published("original video", false);
    await enqueue(await owner());
    stagedRender();
    const head = storage.head.bind(storage);
    let stagedKey: string | undefined;
    let deletionStatus: number | undefined;
    vi.spyOn(storage, "head").mockImplementationOnce(async (key) => {
      stagedKey = key;
      const verified = await head(key);
      deletionStatus = (await removeRecording()).status;
      return verified;
    });

    await deferredRunner().drain();

    expect(deletionStatus).toBe(204);
    expect(stagedKey).toBeDefined();
    expect(storage.objects.has(stagedKey!)).toBe(false);
    expect(await outputs()).toEqual([]);
    expect(await work()).toEqual([expect.objectContaining({ state: "stale" })]);
  });

  it("settles a deleted recording's queued guest work as stale before rendering", async () => {
    await published("original video", false);
    await enqueue(await owner());
    expect((await removeRecording()).status).toBe(204);
    stagedRender();

    await deferredRunner().drain();

    expect(await work()).toEqual([expect.objectContaining({ state: "stale" })]);
    expect(await outputs()).toEqual([]);
    expect(vi.mocked(renderRecording)).not.toHaveBeenCalled();
  });

  it("does not grant another attempt after the last claim crashes", async () => {
    await published("original video", false);
    await enqueue(await owner());
    const orphan = `outputs/${t.sessionId}/${t.recordingId}/out_last_crash.mp4`;
    storage.put(orphan, "abandoned bytes");
    await t.db.query(
      `UPDATE deferred_guest_video_work SET state = 'running', attempts = 1,
       locked_until = now() - interval '1 minute', staged_key = $2 WHERE recording_id = $1`,
      [t.recordingId, orphan],
    );
    stagedRender();

    // Give the watchdog a turn even if an embedded DB retry loop keeps resolving microtasks.
    const transaction = t.db.transaction.bind(t.db);
    vi.spyOn(t.db, "transaction").mockImplementation(async (fn) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return transaction(fn);
    });
    const worker = deferredRunner({ maxAttempts: 1 });
    const draining = worker.drain();
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        draining,
        new Promise<never>((_resolve, reject) => {
          watchdog = setTimeout(() => reject(new Error("Final crashed claim did not drain within two seconds")), 2000);
        }),
      ]);
    } finally {
      clearTimeout(watchdog);
      worker.stop();
      await draining;
    }

    expect(await work()).toEqual([expect.objectContaining({ state: "failed" })]);
    expect(storage.objects.has(orphan)).toBe(false);
    expect(vi.mocked(renderRecording)).not.toHaveBeenCalled();
    expect((await outputs()).map((o) => o.kind)).toEqual(["combined"]);
  });

  it("reuses an already-published guest video without rendering a duplicate", async () => {
    await published();
    const original = await outputs();
    const host = await owner();
    await enqueue(host);
    stagedRender();

    await deferredRunner().drain();

    expect(await enqueue(host)).toMatchObject({ state: "done" });
    expect(await outputs()).toEqual(original);
    expect(vi.mocked(renderRecording)).not.toHaveBeenCalled();
  });

  it("records the staged key durably before upload and clears it after publishing", async () => {
    await published("original video", false);
    await enqueue(await owner());
    stagedRender();
    const stage = () => t.db.query(
      "SELECT state, attempts, staged_key FROM deferred_guest_video_work WHERE recording_id = $1", [t.recordingId],
    );
    const upload = storage.uploadFrom.bind(storage);
    let inFlight: unknown;
    let candidateKey: string | undefined;
    vi.spyOn(storage, "uploadFrom").mockImplementationOnce(async (key, path, type) => {
      candidateKey = key;
      inFlight = await stage();
      return upload(key, path, type);
    });

    await deferredRunner().drain();

    expect(candidateKey).toEqual(expect.stringMatching(/\.mp4$/));
    expect(inFlight).toEqual([{ state: "running", attempts: 1, staged_key: candidateKey }]);
    expect(await stage()).toEqual([{ state: "done", attempts: 1, staged_key: null }]);
    expect(storage.objects.has(candidateKey!)).toBe(true);
  });

  it("never claims or renders queued work with the worker flag off", async () => {
    await published("original video", false);
    await enqueue(await owner());
    const download = vi.spyOn(storage, "downloadTo");
    stagedRender();

    await runner().drain();

    expect(await t.db.query("SELECT state, attempts FROM deferred_guest_video_work WHERE recording_id = $1",
      [t.recordingId])).toEqual([{ state: "queued", attempts: 0 }]);
    expect(download).not.toHaveBeenCalled();
    expect(renderRecording).not.toHaveBeenCalled();
  });

  async function expiredStage(key: string) {
    await enqueue(await owner());
    await t.db.query(
      `UPDATE deferred_guest_video_work SET state = 'running', attempts = 1, staged_key = $2,
         locked_until = now() - interval '1 minute' WHERE recording_id = $1`,
      [t.recordingId, key],
    );
  }

  it("sweeps an expired stage after flag-off raw purge and retains published exports", async () => {
    const raw = await published();
    const prior = await outputs();
    const key = `outputs/${t.sessionId}/${t.recordingId}/out_retired.mp4`;
    await expiredStage(key);
    storage.put(key, "staged before the flag was off");
    await schedulePurge();

    await runner().drain();

    expect(await rawRemoved()).not.toBeNull();
    expect(storage.objects.has(raw)).toBe(false);
    expect(storage.objects.has(key)).toBe(false);
    expect(await work()).toEqual([expect.objectContaining({ state: "stale" })]);
    expect(await outputs()).toEqual(prior);
    expect(prior.every((file) => storage.objects.has(file.storage_key))).toBe(true);
  });

  it("tracks an absent superseded stage until the crashed runner's upload lands late", async () => {
    await published("original video", false);
    const key = `outputs/${t.sessionId}/${t.recordingId}/out_late.mp4`;
    await expiredStage(key);
    stagedRender();

    await deferredRunner().drain();

    expect(await work()).toEqual([expect.objectContaining({ state: "done" })]);
    expect(storage.objects.has(key)).toBe(false);
    const outstanding = () => t.db.query("SELECT storage_key FROM deferred_guest_video_cleanup WHERE recording_id = $1",
      [t.recordingId]);
    expect(await outstanding()).toEqual([{ storage_key: key }]);
    // The original runner has crashed. Only the storage backend completes its earlier write.
    storage.put(key, "late payload");
    await t.db.query("UPDATE deferred_guest_video_cleanup SET run_after = now() WHERE storage_key = $1", [key]);
    await runner().drain();

    expect(storage.objects.has(key)).toBe(false);
    expect(await outstanding()).toEqual([]);
    expect((await outputs()).every((file) => storage.objects.has(file.storage_key))).toBe(true);
  });

  it.each([false, true])("hands back a gracefully interrupted guest render without charging an attempt (expired: %s)", async (expired) => {
    await published("original video", false);
    await enqueue(await owner());
    let entered!: () => void;
    const rendering = new Promise<void>((resolve) => { entered = resolve; });
    vi.mocked(renderRecording).mockImplementationOnce(async () => {
      const signal = currentCancelSignal()!;
      entered();
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const worker = deferredRunner({ maxAttempts: 1 });
    const draining = worker.drain();
    await Promise.race([rendering, draining.then(() => { throw new Error("No render was started"); })]);
    if (expired) {
      await t.db.query("UPDATE deferred_guest_video_work SET locked_until = now() - interval '1 second' WHERE recording_id = $1",
        [t.recordingId]);
    }
    await worker.shutdown();
    await draining;

    expect(await t.db.query("SELECT state, attempts, locked_until FROM deferred_guest_video_work WHERE recording_id = $1",
      [t.recordingId])).toEqual([{ state: "queued", attempts: 0, locked_until: null }]);
    stagedRender();
    await deferredRunner({ maxAttempts: 1 }).drain();
    expect(await work()).toEqual([expect.objectContaining({ state: "done" })]);
  });

  it("refunds a graceful stop that times out without handing out a live lease", async () => {
    await published("original video", false);
    await enqueue(await owner());
    let entered!: () => void;
    let release!: () => void;
    const rendering = new Promise<void>((resolve) => { entered = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(renderRecording).mockImplementationOnce(async () => {
      entered();
      await blocked;
      throw new Error("end uncooperative media work");
    });
    const worker = deferredRunner({ maxAttempts: 1 });
    const draining = worker.drain();
    await Promise.race([rendering, draining.then(() => { throw new Error("No render was started"); })]);

    try {
      await worker.shutdown();
      expect(await t.db.query(
        `SELECT state, attempts, locked_until > now() AS live FROM deferred_guest_video_work WHERE recording_id = $1`,
        [t.recordingId],
      )).toEqual([{ state: "running", attempts: 0, live: true }]);
      await deferredRunner({ maxAttempts: 1 }).drain();
      expect(renderRecording).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await draining;
    }
    await t.db.query("UPDATE deferred_guest_video_work SET locked_until = now() - interval '1 second' WHERE recording_id = $1",
      [t.recordingId]);
    stagedRender();
    await deferredRunner({ maxAttempts: 1 }).drain();
    expect(await work()).toEqual([expect.objectContaining({ state: "done" })]);
  });

  it("marks scratch with its live deferred claim and makes it reclaimable after expiry", async () => {
    await published("original video", false);
    await enqueue(await owner());
    const databaseUrl = "pglite:///tmp/tapry-deferred-scratch-test-marker";
    let marker: { jobId: string; claimedAt: string; attempts: number; instance: string } | undefined;
    let markerError: unknown;
    let removableWhileRunning: boolean | undefined;
    vi.mocked(renderRecording).mockImplementationOnce(async (_tracks, opts) => {
      try {
        marker = JSON.parse(await readFile(join(dirname(opts.workDir), ".tapry-owner"), "utf8"));
        removableWhileRunning = await temporaryClaimRemovable(t.db, marker!);
      } catch (err) {
        markerError = err;
      }
      throw new Error("simulated media failure");
    });

    await deferredRunner({ databaseUrl, maxAttempts: 1 }).drain();

    expect(markerError).toBeUndefined();
    expect(marker).toMatchObject({ instance: scratchInstance(databaseUrl), attempts: 1, claimedAt: expect.any(String) });
    expect(removableWhileRunning).toBe(false);
    await t.db.query("UPDATE deferred_guest_video_work SET locked_until = now() - interval '20 minutes' WHERE recording_id = $1",
      [t.recordingId]);
    expect(await temporaryClaimRemovable(t.db, marker!)).toBe(true);
  });

  it("still handles recording expiry when a deferred claim throws out of its transaction", async () => {
    await published("original video", false);
    await enqueue(await owner());
    await t.db.query("UPDATE recordings SET keep_until = now() - interval '1 minute' WHERE id = $1", [t.recordingId]);
    const transaction = t.db.transaction.bind(t.db);
    let injected = false;
    vi.spyOn(t.db, "transaction").mockImplementation((fn) => transaction((tx) => fn({
      query: (sql, params) => {
        if (!injected && sql.includes("FROM deferred_guest_video_work w JOIN recordings r")) {
          injected = true;
          throw new Error("deferred claim database fault");
        }
        return tx.query(sql, params);
      },
    })));

    const failure = await deferredRunner({ cloud: true }).drain().catch((err: unknown) => err);

    expect(injected).toBe(true);
    expect(failure).toBeUndefined();
    expect(await t.db.query("SELECT deleted_at FROM recordings WHERE id = $1", [t.recordingId]))
      .toEqual([{ deleted_at: expect.any(Date) }]);
  });

  it("keeps a staged object when publication committed before the connection reported failure", async () => {
    await published("original video", false);
    await enqueue(await owner());
    stagedRender();
    const transaction = t.db.transaction.bind(t.db);
    let lostReply = false;
    vi.spyOn(t.db, "transaction").mockImplementation(async (fn) => {
      const result = await transaction(fn);
      if (!lostReply && result === true) {
        lostReply = true;
        throw new Error("commit reply lost");
      }
      return result;
    });

    await deferredRunner().drain();

    expect(lostReply).toBe(true);
    expect(await work()).toEqual([expect.objectContaining({ state: "done" })]);
    const guest = (await outputs()).find((file) => file.kind === "video");
    expect(guest).toBeDefined();
    expect(storage.objects.get(guest!.storage_key)?.data.toString()).toBe(candidate);
  });

  it("aborts rendering when a lease renewal reports lost ownership", async () => {
    await published("original video", false);
    await enqueue(await owner());
    let aborted: boolean | undefined;
    vi.mocked(renderRecording).mockImplementationOnce(async () => {
      const signal = currentCancelSignal()!;
      await t.db.query("UPDATE deferred_guest_video_work SET state = 'stale' WHERE recording_id = $1", [t.recordingId]);
      aborted = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 1500);
        signal.addEventListener("abort", () => { clearTimeout(timer); resolve(true); }, { once: true });
      });
      throw new Error("end simulated media work");
    });

    await deferredRunner({ lockMs: 1000 }).drain();

    expect(aborted).toBe(true);
    expect(await work()).toEqual([expect.objectContaining({ state: "stale" })]);
    expect((await outputs()).map((file) => file.kind)).toEqual(["combined"]);
  });

  it("refuses deferred guest work for the host's own camera", async () => {
    await uploadSource("video", "host camera source", t.host.token);
    await published("original video", false);
    await expect(t.services.processing.enqueueDeferredGuestVideo(
      await owner(), t.studio.id, t.recordingId, 1, t.host.participantId,
    )).rejects.toMatchObject({ status: 404, code: "guest_video_not_found" });
    expect(await work()).toEqual([]);
  });

  it("locks the recording and its work before the failed-upload owner retires the stage", async () => {
    await published("original video", false);
    await enqueue(await owner());
    stagedRender();
    vi.spyOn(storage, "uploadFrom").mockRejectedValueOnce(new Error("staged upload failed"));
    const statements: string[][] = [];
    const transaction = t.db.transaction.bind(t.db);
    vi.spyOn(t.db, "transaction").mockImplementation((fn) => transaction((tx) => {
      const queries: string[] = [];
      statements.push(queries);
      return fn({
        query(sql, params) {
          queries.push(sql);
          return tx.query(sql, params);
        },
      });
    }));

    await deferredRunner().drain();

    const retirement = statements.find((queries) => queries.some((sql) => sql.includes("INSERT INTO deferred_guest_video_cleanup")));
    expect(retirement?.map((sql) => sql.trim())).toEqual([
      expect.stringMatching(/SELECT .* FROM recordings .* FOR UPDATE/),
      expect.stringMatching(/UPDATE deferred_guest_video_work SET staged_key = NULL/),
      expect.stringMatching(/INSERT INTO deferred_guest_video_cleanup/),
    ]);
  });

  it("fences the refunded owner after a replacement receives the same attempt number", async () => {
    await published("original video", false);
    await enqueue(await owner());
    let oldEntered!: () => void;
    let newEntered!: () => void;
    let finishOld!: () => void;
    let finishNew!: () => void;
    const oldRendering = new Promise<void>((resolve) => { oldEntered = resolve; });
    const newRendering = new Promise<void>((resolve) => { newEntered = resolve; });
    const oldBlocked = new Promise<void>((resolve) => { finishOld = resolve; });
    const newBlocked = new Promise<void>((resolve) => { finishNew = resolve; });
    stagedRender();
    vi.mocked(renderRecording)
      .mockImplementationOnce(async () => {
        oldEntered();
        await oldBlocked;
        throw new Error("end old media work");
      })
      .mockImplementationOnce(async (tracks, opts) => {
        newEntered();
        await newBlocked;
        const path = join(opts.workDir, "replacement.mp4");
        await mkdir(opts.workDir, { recursive: true });
        await writeFile(path, candidate);
        return [{
          path, kind: "video", participantId: tracks[0]!.participantId, trackId: tracks[0]!.trackId,
          durationMs: 1000, contentType: "video/mp4", fileName: "Guest - video.mp4",
        }];
      });
    const ownerClaim = async () => (await t.db.query<{ attempts: number; claimed_at: string }>(
      "SELECT attempts, claimed_at::text AS claimed_at FROM deferred_guest_video_work WHERE recording_id = $1", [t.recordingId],
    ))[0]!;
    const worker = deferredRunner({ maxAttempts: 1 });
    const draining = worker.drain();
    let replacement: Promise<void> | undefined;

    try {
      await Promise.race([oldRendering, draining.then(() => { throw new Error("Original render never started"); })]);
      const original = await ownerClaim();
      expect(original.attempts).toBe(1);
      await worker.shutdown();
      expect((await ownerClaim()).attempts).toBe(0);
      await t.db.query("UPDATE deferred_guest_video_work SET locked_until = now() - interval '1 second' WHERE recording_id = $1",
        [t.recordingId]);
      replacement = deferredRunner({ maxAttempts: 1 }).drain();
      await Promise.race([newRendering, replacement.then(() => { throw new Error("Replacement render never started"); })]);
      const current = await ownerClaim();
      expect(current.attempts).toBe(original.attempts);
      expect(current.claimed_at).not.toBe(original.claimed_at);

      const publish = vi.fn(async () => {});
      expect(await runner().publishDeferredGuestVideo(
        t.recordingId, 1, t.guest.participantId, publish, original.attempts, original.claimed_at,
      )).toBe(false);
      expect(publish).not.toHaveBeenCalled();
      expect(await work()).toEqual([expect.objectContaining({ state: "running" })]);
    } finally {
      finishOld();
      finishNew();
      await draining;
      await replacement;
    }
    expect(await work()).toEqual([expect.objectContaining({ state: "done" })]);
    expect((await outputs()).map((file) => file.kind)).toEqual(["combined", "video"]);
  });

  it("bounds a hanging stage delete and still handles recording expiry in the same pass", async () => {
    await published();
    const key = `outputs/${t.sessionId}/${t.recordingId}/out_hanging.mp4`;
    storage.put(key, "abandoned output");
    await t.db.query("INSERT INTO deferred_guest_video_cleanup (storage_key, recording_id) VALUES ($1, $2)",
      [key, t.recordingId]);
    await t.db.query("UPDATE recordings SET keep_until = now() - interval '1 minute' WHERE id = $1", [t.recordingId]);
    let release!: () => void;
    const hanging = new Promise<void>((resolve) => { release = resolve; });
    let deleting: AbortSignal | undefined;
    const workerStorage: import("../src/server/storage").Storage = storage;
    const remove = vi.spyOn(workerStorage, "delete").mockImplementationOnce(async (_keys, signal) => {
      deleting = signal;
      await hanging;
    });
    const draining = new JobRunner(t.db, t.services.storage, {
      ffmpeg: "ffmpeg", ffprobe: "ffprobe", lockMs: 1000, cloud: true,
    }).drain();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const drained = await Promise.race([
        draining.then(() => true),
        new Promise<false>((resolve) => { deadline = setTimeout(() => resolve(false), 2000); }),
      ]);
      expect(drained).toBe(true);
      expect(remove).toHaveBeenCalled();
      expect(deleting?.aborted).toBe(true);
      expect(await t.db.query("SELECT deleted_at FROM recordings WHERE id = $1", [t.recordingId]))
        .toEqual([{ deleted_at: expect.any(Date) }]);
      expect(await t.db.query("SELECT storage_key FROM deferred_guest_video_cleanup WHERE storage_key = $1", [key]))
        .toEqual([{ storage_key: key }]);
    } finally {
      clearTimeout(deadline);
      release();
      await draining;
    }
  });

  it("expires only confirmed absent stages after the scratch grace and removes old objects that did land", async () => {
    await published();
    const keys = ["recent", "expired-missing", "expired-present", "expired-unreachable"].map((label) =>
      `outputs/${t.sessionId}/${t.recordingId}/out_${label}.mp4`);
    const [recent, , present, unreachable] = keys;
    for (const key of keys) await t.db.query(
      "INSERT INTO deferred_guest_video_cleanup (storage_key, recording_id) VALUES ($1, $2)",
      [key, t.recordingId],
    );
    await t.db.query(`UPDATE deferred_guest_video_cleanup SET retired_at = now() - interval '25 hours'
                       WHERE recording_id = $1 AND storage_key <> $2`, [t.recordingId, recent]);
    storage.put(present!, "late stage");
    const head = storage.head.bind(storage);
    vi.spyOn(storage, "head").mockImplementation(async (key) => {
      if (key === unreachable) throw new Error("storage unavailable");
      return head(key);
    });

    await runner().drain();

    expect(storage.objects.has(present!)).toBe(false);
    expect(await t.db.query(
      "SELECT storage_key FROM deferred_guest_video_cleanup WHERE recording_id = $1 ORDER BY storage_key", [t.recordingId],
    )).toEqual([unreachable, recent].map((storage_key) => ({ storage_key })));
    expect((await outputs()).every((file) => storage.objects.has(file.storage_key))).toBe(true);
  });
});
