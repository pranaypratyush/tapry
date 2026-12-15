import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

it.each(['spaced key', 'colon key', 'multiline', 'chapter'])("skips damaged media with %s", async (variant) => {
  const dir = await mkdtemp(join(tmpdir(), 'tapry-odd-tags-'));
  try {
    const ffmpeg = process.env.FFMPEG_PATH ?? 'ffmpeg';
    const source = join(process.cwd(), 'test/fixtures/damaged-tagged.webm');
    const good = join(dir, 'good.webm'); const bad = join(dir, 'bad.webm');
    execFileSync(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24:duration=1', '-c:v', 'libvpx-vp9', good]);
    const metadata = variant === 'spaced key' ? 'my_note=No space left on device' : variant === 'colon key' ? 'my:key=No space left on device' : variant === 'multiline' ? 'title=first\nNo space left on device' : 'title=normal';
    const chapter = join(dir, 'chapter.txt');
    await writeFile(chapter, ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=40\ntitle=No space left on device\n');
    execFileSync(ffmpeg, ['-y', '-v', 'error', '-i', source, '-i', chapter, '-map', '0', '-map_metadata', variant === 'chapter' ? '1' : '-1', '-map_chapters', variant === 'chapter' ? '1' : '-1', '-c', 'copy', '-metadata:s:v:0', metadata, bad], { stdio: 'ignore' });
    if (variant === 'spaced key') { const data = await readFile(bad); const at = data.indexOf('MY_NOTE'); expect(at).toBeGreaterThan(-1); data.write('MY NOTE', at); await writeFile(bad, data); }
    const printed = spawnSync(ffmpeg, ['-hide_banner', '-i', bad], { encoding: 'utf8' }).stderr;
    expect(printed).toContain('No space left on device');
    expect(printed).toContain(variant === 'spaced key' ? 'MY NOTE' : variant === 'colon key' ? 'MY:KEY' : variant === 'chapter' ? 'Chapter #' : 'first');
    const tracks: TrackInput[] = [good, bad].map((rawPath, i) => ({ trackId: i ? 'guest' : 'host', participantId: i ? 'g' : 'h', participantName: i ? 'Guest' : 'Host', kind: 'video', rawPath, offsetMs: 0 }));
    const skipped: SkippedTrack[] = [];
    const outputs = await renderRecording(tracks, { ffmpeg, ffprobe: 'ffprobe', workDir: dir, durationMs: 1000, videoQuality: '720p', font: null, onSkipped: s => skipped.push(s) });
    expect(skipped.map(s => s.trackId)).toEqual(['guest']);
    expect(outputs.some(o => o.trackId === 'host')).toBe(true);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 120_000);

it.skipIf(!existsSync('/dev/full'))('classifies real FFmpeg output when /dev/full rejects a trailer', async () => {
  const { FfmpegError, isStorageFailure } = await import('../src/ffmpeg.js');
  const result = spawnSync(process.env.FFMPEG_PATH ?? 'ffmpeg', ['-y', '-hide_banner', '-f', 'lavfi', '-i', 'testsrc2=size=32x32:rate=5:duration=1', '-c:v', 'ffv1', '-f', 'matroska', '/dev/full'], { encoding: 'utf8' });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('No space left on device');
  expect(isStorageFailure(new FfmpegError('ffmpeg exited', result.stderr.slice(-2000)))).toBe(true);
});
