import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { renderRecording, type SkippedTrack, type TrackInput } from '../src/pipeline.js';

it.each([
  ['stream', 'No space left on device'], ['stream', 'Disk quota exceeded'], ['global', 'No space left on device'],
])('skips a damaged file with %s metadata %s', async (where, title) => {
  const dir = await mkdtemp(join(tmpdir(), 'tapry-media-tag-'));
  try {
    const ffmpeg = process.env.FFMPEG_PATH ?? 'ffmpeg';
    const good = join(dir, 'good.webm');
    const bad = join(dir, 'bad.webm');
    execFileSync(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24:duration=1', '-c:v', 'libvpx-vp9', good]);
    execFileSync(ffmpeg, ['-y', '-v', 'error', '-i', join(process.cwd(), 'test/fixtures/damaged-tagged.webm'), '-map_metadata', '-1', '-c', 'copy', '-metadata', `title=${where === 'global' ? title : 'normal'}`, '-metadata:s:v:0', `title=${where === 'stream' ? title : 'normal'}`, bad]);
    const tracks: TrackInput[] = [good, bad].map((rawPath, i) => ({ trackId: i ? 'guest' : 'host', participantId: i ? 'g' : 'h', participantName: i ? 'Guest' : 'Host', kind: 'video', rawPath, offsetMs: 0 }));
    const skipped: SkippedTrack[] = [];
    const outputs = await renderRecording(tracks, { ffmpeg, ffprobe: 'ffprobe', workDir: dir, durationMs: 1000, videoQuality: '720p', font: null, onSkipped: s => skipped.push(s) });
    expect(skipped.map(s => s.trackId)).toEqual(['guest']);
    expect(outputs.some(o => o.trackId === 'host')).toBe(true);
    expect(outputs.some(o => o.trackId === 'guest')).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 120_000);
