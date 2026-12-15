import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { canDirectCompose, renderRecording, type TrackInput } from "../src/pipeline.js";
afterEach(() => vi.unstubAllEnvs());

it("renders twelve direct inputs and declines the next input and participant", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tapry-bound-graph-"));
  try {
    const seed = join(dir, "seed.webm"), mic = join(dir, "mic.webm");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=24:duration=1", "-c:v", "libvpx-vp9", seed]);
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=701:duration=1", "-c:a", "libopus", mic]);
    const tracks: TrackInput[] = [];
    const add = async (id: string, participantId: string, kind: TrackInput["kind"], offsetMs = 0, endOffsetMs?: number) => {
      const rawPath = join(dir, `${id}.webm`); await copyFile(kind === "audio" ? mic : seed, rawPath);
      tracks.push({ trackId: id, participantId, participantName: participantId, kind, rawPath, offsetMs, endOffsetMs });
    };
    for (let i = 0; i < 4; i++) await add(`cam${i}`, `p${i}`, "video");
    for (let i = 0; i < 4; i++) await add(`rejoin${i}`, `p${i}`, "video", 250);
    await add("screen0", "p0", "screen", 100, 600); await add("screen1", "p1", "screen", 200, 700);
    await add("audio0", "p0", "audio"); await add("audio1", "p1", "audio");
    expect(tracks).toHaveLength(12);
    const trace = join(dir, "measure.jsonl"), wrapper = join(dir, "short-ffmpeg.py");
    await writeFile(wrapper, `#!/usr/bin/env python3
import json, os, sys, time
args = sys.argv[1:]
for i in range(len(args)-1):
    if args[i] == '-t': args[i+1] = '0.25'
start = time.monotonic()
pid = os.fork()
if pid == 0: os.execvp('ffmpeg', ['ffmpeg', *args])
_, status, usage = os.wait4(pid, 0)
code = os.waitstatus_to_exitcode(status)
with open(${JSON.stringify(trace)}, 'a') as out:
    out.write(json.dumps({'args': args, 'exit': code, 'seconds': time.monotonic()-start, 'rss_kib': usage.ru_maxrss}) + '\\n')
sys.exit(code if code >= 0 else 128-code)
`, { mode: 0o700 });
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    const opts = { ffmpeg: wrapper, ffprobe: "ffprobe", workDir: dir, durationMs: 1500, videoQuality: "720p" as const,
      frameRate: "24" as const, font: null, nameLabels: false, availableParallelism: () => 4 };
    expect(await canDirectCompose(tracks, opts)).toBe(true);
    expect(await canDirectCompose([...tracks, { ...tracks[0]!, trackId: "over", rawPath: join(dir, "over.webm") }], opts)).toBe(false);
    expect(await canDirectCompose([...tracks.slice(0, 11), { ...tracks[0]!, trackId: "fifth", participantId: "p4", rawPath: join(dir, "fifth.webm") }], opts)).toBe(false);
    expect(await canDirectCompose(tracks, { ...opts, combinedLayout: "speaker", durationMs: 1_800_001 })).toBe(false);
    const fallback = vi.fn();
    const outputs = await renderRecording(tracks, { ...opts, onDirectCompositionFallback: fallback, timeoutMs: 120000 });
    expect(fallback).not.toHaveBeenCalled(); expect(outputs).toHaveLength(9);
    const commands = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; exit: number; seconds: number; rss_kib: number });
    const graph = commands.find((entry) => entry.args.includes("-filter_complex") && entry.args.some((arg) => arg.includes("direct-")))!;
    expect(graph.exit).toBe(0); expect(graph.args.filter((arg) => arg === "-i")).toHaveLength(12);
    const expression = graph.args[graph.args.indexOf("-filter_complex") + 1]!;
    expect(expression.match(/between\(t,/g)).toHaveLength(4);
    console.info("Twelve-input graph", JSON.stringify({ graphBytes: Buffer.byteLength(expression), seconds: graph.seconds, rssKiB: graph.rss_kib }));
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 180000);
