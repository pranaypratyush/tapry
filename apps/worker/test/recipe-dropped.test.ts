import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { FfmpegError, run } from '../src/ffmpeg.js';
import { NO_FILTERS } from '@tapry/shared';
import { buildOutputRecipes, effectiveEffects, renderRecording, type SkippedTrack, type TrackInput } from '../src/pipeline.js';

vi.mock('../src/ffmpeg.js', async (original) => ({
  ...await original<typeof import('../src/ffmpeg.js')>(),
  probeStreams: async () => ['video'],
  probeDurationMs: async () => 4000,
  probeFrameTimesMs: async () => Array.from({ length: 9 }, (_, i) => i * 500),
  probeVideoHeight: async () => null,
  run: vi.fn<typeof run>(),
}));

it('reports an unreadable overlapping piece and merges both remaining recipe pieces', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tapry-recipe-'));
  try {
    const track = (trackId: string, offsetMs: number): TrackInput => ({ trackId, participantId: 'p', participantName: 'P', kind: 'video', rawPath: `${trackId}.webm`, offsetMs });
    const tracks = [track('first', 0), track('broken', 1000), track('last', 2000)];
    expect(buildOutputRecipes(tracks)[0]!.pieces.map(t => t.trackId)).toEqual(['first', 'broken', 'last']);
    const ffmpeg = vi.mocked(run);
    ffmpeg.mockImplementation(async (_bin, args) => {
      if (args.includes('broken.webm')) throw new FfmpegError('unreadable', 'fixture');
      const path = args.at(-1);
      if (path?.startsWith(dir)) await writeFile(path, '');
      return '';
    });
    const skipped: SkippedTrack[] = [];
    const outputs = await renderRecording(tracks, { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', workDir: dir, durationMs: 4000, videoQuality: '720p', font: null, onSkipped: s => skipped.push(s) });
    expect(skipped.map(s => s.trackId)).toEqual(['broken']);
    expect(outputs.some(o => o.kind === 'video')).toBe(true);
    const video = outputs.find((output) => output.trackId === 'first' && output.kind === 'video')!;
    const merge = ffmpeg.mock.calls.find(([, args]) => args.at(-1) === video.path)![1];
    const part = (trackId: string) => ffmpeg.mock.calls.find(([, args]) =>
      args.includes(`${trackId}.webm`) && args.at(-1)?.endsWith('.part.mp4'))![1].at(-1)!;
    expect(merge).toContain(part('first'));
    expect(merge).toContain(part('last'));
    expect(merge).not.toContain(part('broken'));
    expect(merge.join(' ')).toContain('blend=all_mode=lighten');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


it('renders the legacy mask selected by the effects contract', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tapry-contract-mask-'));
  try {
    const track: TrackInput = { trackId: 'cam', participantId: 'p', participantName: 'P', kind: 'video',
      rawPath: 'cam.webm', offsetMs: 0, filters: { ...NO_FILTERS, background: 'blur' },
      mask: { rawPath: 'mask.webm', offsetMs: 0 } };
    const selected = effectiveEffects(track);
    const ffmpeg = vi.mocked(run);
    ffmpeg.mockReset();
    ffmpeg.mockImplementation(async (_bin, args) => {
      const output = args.at(-1);
      if (output?.startsWith(dir)) await writeFile(output, '');
      return '';
    });
    await renderRecording([track], { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', workDir: dir,
      durationMs: 4000, videoQuality: '720p', font: null });
    const camera = ffmpeg.mock.calls.find(([, args]) => args.includes('cam.webm'))![1];
    expect(camera.includes('mask.webm')).toBe(selected.mode === 'legacy' && !!selected.mask);
    expect(camera.includes('-filter_complex')).toBe(selected.mode === 'legacy' && !!selected.mask);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it.each(['false', 'true'] as const)('uses recipe identity for output with direct=%s', async (direct) => {
  const dir = await mkdtemp(join(tmpdir(), 'tapry-contract-recipe-'));
  const old = process.env.DIRECT_COMPOSITION;
  try {
    process.env.DIRECT_COMPOSITION = direct;
    const track: TrackInput = { trackId: 'cam', participantId: 'p', participantName: 'P', kind: 'video', rawPath: 'cam.webm', offsetMs: 0 };
    const recipe = buildOutputRecipes([track])[0]!;
    const ffmpeg = vi.mocked(run);
    ffmpeg.mockReset();
    ffmpeg.mockImplementation(async (_bin, args) => {
      const output = args.at(-1);
      if (output?.startsWith(dir)) await writeFile(output, '');
      return '';
    });
    const outputs = await renderRecording([track], { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', workDir: dir,
      durationMs: 4000, videoQuality: '720p', font: null, nameLabels: false,
      availableParallelism: () => 16 });
    expect(outputs.find((output) => output.trackId === track.trackId)).toMatchObject({
      participantId: recipe.participantId, kind: recipe.kind,
    });
  } finally {
    if (old === undefined) delete process.env.DIRECT_COMPOSITION;
    else process.env.DIRECT_COMPOSITION = old;
    await rm(dir, { recursive: true, force: true });
  }
});

it.each([
  ["false", "No space left on device"], ["true", "No space left on device"],
  ["false", "Disk quota exceeded"], ["true", "Disk quota exceeded"],
] as const)("does not skip a storage failure with direct=%s: %s", async (direct, reason) => {
  const dir = await mkdtemp(join(tmpdir(), "tapry-disk-error-"));
  const old = process.env.DIRECT_COMPOSITION;
  try {
    process.env.DIRECT_COMPOSITION = direct;
    const tracks: TrackInput[] = ["first", "broken", "last"].map((trackId, i) => ({
      trackId, participantId: "p", participantName: "P", kind: "video", rawPath: `${trackId}.webm`, offsetMs: i * 1000,
    }));
    const ffmpeg = vi.mocked(run);
    ffmpeg.mockReset();
    ffmpeg.mockImplementation(async (_bin, args) => {
      if (args.includes("broken.webm")) throw new FfmpegError("ffmpeg exited", reason);
      const path = args.at(-1);
      if (path?.startsWith(dir)) await writeFile(path, "");
      return "";
    });
    const skipped: SkippedTrack[] = [];
    const result = renderRecording(tracks, { ffmpeg: "ffmpeg", ffprobe: "ffprobe", workDir: dir,
      durationMs: 4000, videoQuality: "720p", font: null, onSkipped: (value) => skipped.push(value) });
    await expect(result).rejects.toMatchObject({ stderrTail: reason });
    expect(skipped).toEqual([]);
  } finally {
    if (old === undefined) delete process.env.DIRECT_COMPOSITION;
    else process.env.DIRECT_COMPOSITION = old;
    await rm(dir, { recursive: true, force: true });
  }
});

it("does not retry a video without its filter after an ENOSPC encode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tapry-filter-disk-"));
  const old = process.env.DIRECT_COMPOSITION;
  delete process.env.DIRECT_COMPOSITION;
  try {
    const track: TrackInput = { trackId: "cam", participantId: "p", participantName: "P", kind: "video", rawPath: "cam.webm", offsetMs: 0,
      filters: { ...NO_FILTERS, brightness: 1 } };
    const ffmpeg = vi.mocked(run);
    ffmpeg.mockReset();
    ffmpeg.mockImplementation(async (_bin, args) => {
      if (args.includes("cam.webm") && args.some((arg) => arg.includes("eq="))) throw new FfmpegError("ffmpeg exited", "No space left on device");
      const path = args.at(-1);
      if (path?.startsWith(dir)) await writeFile(path, "");
      return "";
    });
    const skipped: SkippedTrack[] = [];
    await expect(renderRecording([track], { ffmpeg: "ffmpeg", ffprobe: "ffprobe", workDir: dir, durationMs: 4000,
      videoQuality: "720p", font: null, onSkipped: (value) => skipped.push(value) })).rejects.toMatchObject({ stderrTail: "No space left on device" });
    expect(skipped).toEqual([]);
    expect(ffmpeg.mock.calls.filter(([, args]) => args.includes("cam.webm"))).toHaveLength(1);
  } finally {
    if (old === undefined) delete process.env.DIRECT_COMPOSITION; else process.env.DIRECT_COMPOSITION = old;
    await rm(dir, { recursive: true, force: true });
  }
});


it("retries a direct storage failure once conventionally with its filter intact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tapry-filter-direct-disk-"));
  const old = process.env.DIRECT_COMPOSITION;
  process.env.DIRECT_COMPOSITION = "true";
  try {
    const track: TrackInput = { trackId: "cam", participantId: "p", participantName: "P", kind: "video", rawPath: "cam.webm", offsetMs: 0,
      filters: { ...NO_FILTERS, brightness: 1 } };
    const ffmpeg = vi.mocked(run);
    ffmpeg.mockReset();
    ffmpeg.mockImplementation(async (_bin, args) => {
      if (args.includes("cam.webm") && args.some((arg) => arg.includes("eq="))) throw new FfmpegError("ffmpeg exited", "No space left on device");
      const path = args.at(-1);
      if (path?.startsWith(dir)) await writeFile(path, "");
      return "";
    });
    const skipped: SkippedTrack[] = [], fallback = vi.fn();
    await expect(renderRecording([track], { ffmpeg: "ffmpeg", ffprobe: "ffprobe", workDir: dir, durationMs: 4000,
      videoQuality: "720p", font: null, availableParallelism: () => 16,
      onSkipped: (value) => skipped.push(value), onDirectCompositionFallback: fallback })).rejects.toMatchObject({ stderrTail: "No space left on device" });
    const calls = ffmpeg.mock.calls.map(([, args]) => args).filter((args) => args.includes("cam.webm"));
    expect(calls).toHaveLength(2);
    expect(calls.every((args) => args.some((arg) => arg.includes("eq=brightness=")))).toBe(true);
    expect(calls[0]!.some((arg) => arg.includes("/direct-"))).toBe(true);
    expect(calls[1]!.some((arg) => arg.includes("/conventional-"))).toBe(true);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(skipped).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  } finally {
    if (old === undefined) delete process.env.DIRECT_COMPOSITION; else process.env.DIRECT_COMPOSITION = old;
    await rm(dir, { recursive: true, force: true });
  }
});
