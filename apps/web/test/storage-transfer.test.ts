import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";

const control = vi.hoisted(() => ({ abort: vi.fn(), start: vi.fn(), progress: null as (() => void) | null, reject: null as ((err: Error) => void) | null, resolve: null as (() => void) | null }));
vi.mock("@aws-sdk/lib-storage", () => ({
  Upload: class {
    private reject!: (err: Error) => void;
    on(_event: string, fn: () => void) { control.progress = fn; return this; }
    done() {
      if (control.start()) return Promise.resolve({});
      return new Promise((resolve, reject) => { this.reject = reject; control.reject = reject; control.resolve = () => resolve({}); });
    }
    async abort() { control.abort(); this.reject?.(new Error("multipart aborted")); }
  },
}));
import { S3Storage, STORAGE_INACTIVITY_MS, UPLOAD_INACTIVITY_MS } from "../src/server/storage";

let root = "";
afterEach(async () => {
  vi.useRealTimers();
  control.abort.mockReset();
  control.start.mockReset();
  control.progress = null;
  control.reject = null;
  control.resolve = null;
  if (root) await rm(root, { recursive: true, force: true });
});
const storage = () => new S3Storage({ region: "test", bucket: "test", accessKeyId: "test", secretAccessKey: "test", forcePathStyle: true });

it("aborts a stalled response body and the next download can complete", async () => {
  root = await mkdtemp(join(tmpdir(), "transfer-test-"));
  const s = storage();
  const stalled = new Readable({ read() {} });
  const send = vi.fn().mockResolvedValueOnce({ Body: stalled }).mockResolvedValueOnce({ Body: Readable.from([Buffer.from("ok")]) });
  (s as unknown as { client: { send: typeof send } }).client.send = send;
  const controller = new AbortController();
  const pending = s.downloadTo("first", join(root, "first"), controller.signal);
  pending.catch(() => {});
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    controller.abort();
    await vi.waitFor(() => expect(stalled.destroyed).toBe(true), { timeout: 1000 });
    await expect(pending).rejects.toThrow();
    await expect(s.downloadTo("second", join(root, "second"))).resolves.toBeUndefined();
  } finally { stalled.destroy(); await pending.catch(() => {}); }
});

it("aborts a stalled multipart upload and allows the next upload", async () => {
  root = await mkdtemp(join(tmpdir(), "transfer-test-"));
  const path = join(root, "file");
  await writeFile(path, "example");
  control.start.mockReturnValueOnce(false).mockReturnValueOnce(true);
  const controller = new AbortController();
  const s = storage();
  const pending = s.uploadFrom("first", path, "text/plain", controller.signal);
  pending.catch(() => {});
  try {
    await vi.waitFor(() => expect(control.start).toHaveBeenCalledTimes(1));
    controller.abort();
    await vi.waitFor(() => expect(control.abort).toHaveBeenCalledTimes(1), { timeout: 1000 });
    await expect(pending).rejects.toThrow();
    await expect(s.uploadFrom("second", path, "text/plain")).resolves.toBe(7);
  } finally { control.reject?.(new Error("test cleanup")); await pending.catch(() => {}); }
});

it("times out an inactive download body", async () => {
  root = await mkdtemp(join(tmpdir(), "transfer-test-"));
  expect(STORAGE_INACTIVITY_MS).toBe(120_000);
  vi.useFakeTimers();
  const s = storage();
  const stalled = new Readable({ read() {} });
  const send = vi.fn().mockResolvedValue({ Body: stalled });
  (s as unknown as { client: { send: typeof send } }).client.send = send;
  const pending = s.downloadTo("first", join(root, "first"));
  const rejected = expect(pending).rejects.toThrow("Storage download stalled");
  await vi.advanceTimersByTimeAsync(STORAGE_INACTIVITY_MS);
  await rejected;
  expect(stalled.destroyed).toBe(true);
});

it("times out an inactive multipart upload", async () => {
  root = await mkdtemp(join(tmpdir(), "transfer-test-"));
  const path = join(root, "file");
  await writeFile(path, "example");
  expect(STORAGE_INACTIVITY_MS).toBe(120_000);
  expect(UPLOAD_INACTIVITY_MS).toBeGreaterThan(5 * 60_000);
  control.start.mockReturnValue(false);
  vi.useFakeTimers();
  const pending = storage().uploadFrom("first", path, "text/plain");
  pending.catch(() => {});
  try {
    await vi.waitFor(() => expect(control.start).toHaveBeenCalledTimes(1));
    const rejected = expect(pending).rejects.toThrow("Storage upload stalled");
    await vi.advanceTimersByTimeAsync(UPLOAD_INACTIVITY_MS);
    await rejected;
    expect(control.abort).toHaveBeenCalledTimes(1);
  } finally { control.reject?.(new Error("test cleanup")); await pending.catch(() => {}); }
});

it("does not abort a slow upload while awaiting a multipart progress event", async () => {
  root = await mkdtemp(join(tmpdir(), "transfer-test-"));
  const path = join(root, "file");
  await writeFile(path, "example");
  control.start.mockReturnValue(false);
  vi.useFakeTimers();
  const pending = storage().uploadFrom("slow", path, "text/plain");
  pending.catch(() => {});
  try {
    await vi.waitFor(() => expect(control.start).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(control.abort).not.toHaveBeenCalled();
    control.progress?.();
    control.resolve?.();
    await expect(pending).resolves.toBe(7);
  } finally { control.reject?.(new Error("test cleanup")); await pending.catch(() => {}); }
});

it("passes the delete deadline to S3 and avoids requests after it aborts", async () => {
  const s = storage();
  const send = vi.fn().mockResolvedValue({});
  (s as unknown as { client: { send: typeof send } }).client.send = send;
  const controller = new AbortController();

  await s.delete(["first"], controller.signal);

  expect(send).toHaveBeenCalledWith(expect.objectContaining({
    input: expect.objectContaining({ Delete: { Objects: [{ Key: "first" }], Quiet: true } }),
  }), { abortSignal: controller.signal });
  controller.abort();
  await expect(s.delete(["second"], controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(send).toHaveBeenCalledTimes(1);
});
