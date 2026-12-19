import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { JobRunner } from "../src/server/jobs";

vi.mock("../src/server/config", () => ({
  loadConfig: () => ({
    databaseUrl: "postgres://unused",
    ownStorage: {},
    worker: { pollMs: 5000 },
  }),
}));
vi.mock("../src/server/db", () => ({ openDb: async () => ({ query: async () => [] }) }));
vi.mock("../src/server/storage", () => ({
  S3Storage: class { async ensureBucket() {} },
}));
vi.mock("../src/server/own-storage", () => ({
  RoutedStorage: class {},
  StorageTargets: class {},
}));

it("keeps the Docker heartbeat fresh during a long asynchronous job and goes stale when timers stop", async () => {
  const dir = await mkdtemp(join(tmpdir(), "worker-heartbeat-test-"));
  const file = join(dir, "heartbeat");
  let release!: () => void;
  const job = new Promise<void>((resolve) => { release = resolve; });
  const drain = vi.spyOn(JobRunner.prototype, "drain").mockReturnValue(job);
  vi.spyOn(JobRunner.prototype, "heartbeat").mockResolvedValue();
  const signals = ["SIGTERM", "SIGINT"] as const;
  const listeners = signals.map((signal) => process.listeners(signal));
  const currentAge = async () => Date.now() - Number(await readFile(file, "utf8"));
  vi.stubEnv("WORKER_HEARTBEAT_FILE", file);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  try {
    await import("../src/worker-main");
    await vi.advanceTimersByTimeAsync(1000);
    expect(drain).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(drain).toHaveBeenCalledOnce();
    expect(await currentAge()).toBeLessThan(60_000);

    vi.setSystemTime(Date.now() + 60_000);
    expect(await currentAge()).toBeGreaterThanOrEqual(60_000);
  } finally {
    release();
    await job;
    for (const [i, signal] of signals.entries()) {
      for (const listener of process.listeners(signal)) {
        if (!listeners[i]!.includes(listener)) process.removeListener(signal, listener as () => void);
      }
    }
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
