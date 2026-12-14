import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { FfmpegError, run } from '../src/ffmpeg.js';
import { buildOutputRecipes, renderRecording, type SkippedTrack, type TrackInput } from '../src/pipeline.js';

vi.mock('../src/ffmpeg.js', async (original) => ({
  ...await original<typeof import('../src/ffmpeg.js')>(),
  probeStreams: async () => ['video'],
  probeDurationMs: async () => 4000,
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
    const merge = ffmpeg.mock.calls.find(([, args]) => args.at(-1) === join(dir, 'first.mp4'))![1];
    expect(merge).toContain(join(dir, 'first.part.mp4'));
    expect(merge).toContain(join(dir, 'last.part.mp4'));
    expect(merge).not.toContain(join(dir, 'broken.part.mp4'));
    expect(merge.join(' ')).toContain('blend=all_mode=lighten');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
