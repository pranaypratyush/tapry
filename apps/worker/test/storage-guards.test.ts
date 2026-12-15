import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { NO_FILTERS } from '@tapry/shared';
import { FfmpegError, probeFrameTimesMs, probeStreams, probeVideoHeight, run } from '../src/ffmpeg.js';
import { detectSpeech } from '../src/speaker.js';
import { canDirectCompose, renderRecording, type TrackInput } from '../src/pipeline.js';

vi.mock('../src/ffmpeg.js', async (original) => ({
  ...await original<typeof import('../src/ffmpeg.js')>(),
  probeStreams: vi.fn(async () => ['video']), probeDurationMs: vi.fn(async () => 4000),
  probeFrameTimesMs: vi.fn(async () => [0, 1000, 2000, 3000, 4000]), probeVideoHeight: vi.fn(async () => 720), run: vi.fn(),
}));
vi.mock('../src/speaker.js', async (original) => ({ ...await original<typeof import('../src/speaker.js')>(), detectSpeech: vi.fn(async () => []) }));
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); vi.mocked(probeStreams).mockReset().mockResolvedValue(['video']); vi.mocked(probeFrameTimesMs).mockReset().mockResolvedValue([0, 1000, 2000, 3000, 4000]); vi.mocked(probeVideoHeight).mockReset().mockResolvedValue(720); vi.mocked(detectSpeech).mockReset().mockResolvedValue([]); });
const failure = () => new FfmpegError('ffmpeg exited', 'No space left on device');
const camera = (id = 'cam'): TrackInput => ({ trackId: id, participantId: id, participantName: id, kind: 'video', rawPath: `${id}.webm`, offsetMs: 0 });
async function testRender(tracks: TrackInput[], extra: Record<string, unknown> = {}, failClean = false) {
  const dir = await mkdtemp(join(tmpdir(), 'tapry-guard-'));
  vi.stubEnv('DIRECT_COMPOSITION', 'false');
  try {
    vi.mocked(run).mockImplementation(async (_bin, args) => {
      if (failClean && args.some(a => a.includes('afftdn')) && args.includes('-af')) throw failure();
      for (const arg of args) if (arg.startsWith(dir) && /(?:\.mp4|\.wav|\.raw)$/.test(arg)) await writeFile(arg, '');
      return '';
    });
    await expect(renderRecording(tracks, { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', workDir: dir, durationMs: 4000, videoQuality: '720p', font: null, ...extra })).rejects.toMatchObject({ stderrTail: 'No space left on device' });
  } finally { await rm(dir, { recursive: true, force: true }); }
}
it('S2 propagates noise-clean storage failure', async () => {
  await testRender([{ ...camera('mic'), kind: 'audio', filters: { ...NO_FILTERS, noiseRemoval: true } }], {}, true);
});
it('S3 propagates direct admission probe storage failure', async () => {
  vi.stubEnv('DIRECT_COMPOSITION', 'true'); vi.mocked(probeStreams).mockRejectedValueOnce(failure());
  await expect(canDirectCompose([camera()], { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', workDir: '/tmp', durationMs: 4000, videoQuality: '720p', font: null })).rejects.toMatchObject({ stderrTail: 'No space left on device' });
});
it('S4 propagates camera-height probe storage failure', async () => {
  vi.mocked(probeVideoHeight).mockRejectedValueOnce(failure()); await testRender([camera()], { videoQuality: '2160p' });
});
it('S5 propagates speech detection storage failure', async () => {
  vi.mocked(detectSpeech).mockRejectedValueOnce(failure());
  await testRender([camera('a'), camera('b'), { ...camera('mic'), participantId: 'a', kind: 'audio' }], { combinedLayout: 'speaker' });
});
it('S6 propagates legacy mask probe storage failure', async () => {
  vi.mocked(probeFrameTimesMs).mockRejectedValueOnce(failure());
  await testRender([{ ...camera(), filters: { ...NO_FILTERS, background: 'blur' }, mask: { rawPath: 'mask.webm', offsetMs: 0 } }]);
});
it('S9 propagates timed mask probe storage failure', async () => {
  vi.mocked(probeFrameTimesMs).mockRejectedValueOnce(failure());
  await testRender([{ ...camera(), filterSpans: [{ fromMs: 0, toMs: 4000, filters: { ...NO_FILTERS, background: 'blur' } }], masks: [{ rawPath: 'mask.webm', offsetMs: 0 }] }]);
});
