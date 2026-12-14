import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { renderRecording, type TrackInput } from '../src/pipeline.js';

const fixtures = process.env.G3_FIXTURES!;
const out = process.env.G3_GPU_OUT!;
const ffmpeg = process.env.FFMPEG_PATH!;
const real = process.env.G3_REAL_FFMPEG!;
const ffprobe = process.env.FFPROBE_PATH!;
const font = process.env.G3_FONT!;
const trace = process.env.G3_GPU_TRACE!;
const f = (name: string) => join(fixtures, `${name}.mkv`);
const track = (trackId: string, participantId: string, kind: TrackInput['kind'], file: string, offsetMs = 0, endOffsetMs?: number): TrackInput => ({ trackId, participantId, participantName: participantId === 'a' ? 'Alice' : 'Bob', kind, rawPath: f(file), offsetMs, endOffsetMs });
const tracks = [track('av','a','video','red'), track('aa','a','audio','voice-a'), track('bv','b','video','blue'), track('ba','b','audio','voice-b'), track('share','a','screen','white',4000,6000)];
interface Trace { args: string[]; status: number; forced: boolean }

it('uses NVENC and CUDA overlays and recovers from a forced CUDA decode failure', async () => {
  for (const mode of ['normal', 'forced'] as const) {
    process.env.G3_FORCE_CUDA_FAIL = mode === 'forced' ? '1' : '0';
    let actual = '';
    const skipped: unknown[] = [], failed: unknown[] = [];
    const outputs = await renderRecording(tracks, { ffmpeg, ffprobe, workDir: join(out, mode), durationMs: 7000, videoQuality: '1080p', frameRate: '24', videoEncoder: 'h264_nvenc', videoHwaccel: 'cuda', combinedLayout: 'speaker', font, nameLabels: true, onVideoEncoder: result => { actual = result.actual; }, onSkipped: x => skipped.push(x), onFilterFailed: x => failed.push(x) });
    expect(actual, `${mode}: NVENC must actually be used`).toBe('h264_nvenc');
    expect(skipped).toEqual([]); expect(failed).toEqual([]);
    const video = outputs.find(o => o.kind === 'combined'); expect(video).toBeDefined();
    execFileSync(real, ['-v','error','-i',video!.path,'-f','null','-'], { stdio: 'pipe' });
    const pixel = (at: number, x: number, y: number) => [...execFileSync(real, ['-v','error','-ss',String(at),'-i',video!.path,'-frames:v','1','-vf',`crop=2:2:${x}:${y},scale=1:1`,'-pix_fmt','rgb24','-f','rawvideo','-'])];
    const speaker = pixel(1, 100, 100), share = pixel(5, 100, 100), pip = pixel(5, 1700, 900);
    expect(speaker[0]).toBeGreaterThan(speaker[2]! + 40);
    expect(share.reduce((a,b) => a+b, 0)).toBeGreaterThan(600);
    expect(pip[0]).toBeGreaterThan(pip[2]! + 40);
    const entries = readFileSync(trace, 'utf8').trim().split('\n').map(x => JSON.parse(x) as Trace);
    const combined = entries.filter(x => x.args.at(-1)?.endsWith('/combined.mp4') && x.args.at(-1)?.includes(`/${mode}/`));
    const hardware = combined.find(x => x.args.includes('-hwaccel'));
    expect(hardware, `${mode}: accelerated composite attempted`).toBeDefined();
    const graph = hardware!.args[hardware!.args.indexOf('-filter_complex') + 1]!;
    expect(graph).toContain('[f0]'); expect(graph).toContain('[s0]'); expect(graph).toContain('[p0]');
    expect(hardware!.args.filter(x => x === '-hwaccel').length).toBeGreaterThanOrEqual(4);
    if (mode === 'normal') {
      expect(hardware!.status, 'CUDA composite must finish without automatic fallback').toBe(0);
    } else {
      expect(hardware!.forced).toBe(true);
      expect(combined.some(x => !x.args.includes('-hwaccel') && x.status === 0), 'software-decode retry succeeds on NVENC').toBe(true);
    }
  }
}, 600_000);
