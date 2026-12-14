import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { NO_FILTERS } from '@tapry/shared';
import { renderRecording, type TrackInput, type FilterFailure, type SkippedTrack } from '../src/pipeline.js';

const fixtures = process.env.G3_FIXTURES!;
const out = process.env.G3_OUT!;
const ffmpeg = process.env.FFMPEG_PATH!;
const ffprobe = process.env.FFPROBE_PATH!;
const font = process.env.G3_FONT!;
const file = (name: string) => join(fixtures, name + '.mkv');
const track = (trackId: string, participantId: string, kind: TrackInput['kind'], name: string, offsetMs = 0, extra: Partial<TrackInput> = {}): TrackInput => ({ trackId, participantId, participantName: participantId === 'a' ? 'Alice' : 'Bob', kind, rawPath: file(name), offsetMs, ...extra });
const video = (id: string, who: string, name: string, offset = 0, extra: Partial<TrackInput> = {}) => track(id, who, 'video', name, offset, extra);
const audio = (id: string, who: string, name: string, offset = 0, extra: Partial<TrackInput> = {}) => track(id, who, 'audio', name, offset, extra);
const cameras = () => [video('av', 'a', 'red'), video('bv', 'b', 'blue')];
const voices = () => [audio('aa', 'a', 'voice-a'), audio('ba', 'b', 'voice-b')];
const tracks: Record<string, TrackInput[]> = {
  camera_aac: [video('av', 'a', 'camera-audio'), video('bv', 'b', 'blue'), ...voices()],
  speaker_labels: [...cameras(), ...voices()],
  endpoint_tie: [...cameras(), ...voices(), track('s1', 'a', 'screen', 'white', 1000, { endOffsetMs: 3000 }), track('s2', 'b', 'screen', 'green', 3000, { endOffsetMs: 5000 })],
  timestamp_gap: [...cameras(), audio('aa', 'a', 'gapped', 0, { hasGaps: true }), audio('ba', 'b', 'silent')],
  ties: [...cameras(), ...voices()],
  boundaries: [...cameras(), ...voices(), track('screen', 'a', 'screen', 'white', process.env.G3_CONTROL ? 3000 : 2000, { endOffsetMs: 5000 })],
  labels: [...cameras(), ...voices()],
  rejoin: [video('av', 'a', 'red-short'), video('av2', 'a', 'blue-short', 2000), video('bv', 'b', 'green'), ...voices()],
  gaps: [...cameras(), audio('aa', 'a', 'tone-short'), audio('aa2', 'a', 'tone-short', 4000), audio('ba', 'b', 'silent')],
  effects: [video('av', 'a', 'pattern', 0, { filters: { ...NO_FILTERS, look: 'mono', background: 'blur' }, mask: { rawPath: file('mask'), offsetMs: 0 } }), video('bv', 'b', 'blue'), ...voices()],
};
const rgb = (path: string, at: number, x: number, y: number) => {
  const data = execFileSync(ffmpeg, ['-v','error','-ss',String(at),'-i',path,'-frames:v','1','-vf',`crop=2:2:${x}:${y},scale=1:1`,'-pix_fmt','rgb24','-f','rawvideo','-']);
  expect(data.length).toBe(3); return [...data];
};
it('renders identifiable G3 scenarios and asserts non-vacuous cues', async () => {
  expect([fixtures, out, ffmpeg, ffprobe, font].every(Boolean)).toBe(true);
  const manifest: Record<string, string> = {};
  const ledgers: Record<string, unknown> = {};
  for (const [name, input] of Object.entries(tracks)) {
    const failed: FilterFailure[] = [], skipped: SkippedTrack[] = [];
    const outputs = await renderRecording(input, { ffmpeg, ffprobe, workDir: join(out, name), durationMs: 7000, videoQuality: process.env.G3_FULL_SIZE === '1' ? '1080p' : '720p', frameRate: '24', videoEncoder: 'libx264', font, nameLabels: name === 'labels' || name === 'speaker_labels', combinedLayout: name === 'ties' || name === 'speaker_labels' ? 'speaker' : 'grid', onFilterFailed: x => failed.push(x), onSkipped: x => skipped.push(x) });
    expect(failed, `${name}: filters`).toEqual([]); expect(skipped, `${name}: skipped`).toEqual([]);
    const combined = outputs.find(o => o.kind === 'combined'); expect(combined, name).toBeDefined();
    manifest[name] = name === 'camera_aac' ? outputs.find(o => o.kind === 'video' && o.participantId === 'a')!.path : combined!.path;
    if (name === 'camera_aac') {
      const stream = execFileSync(ffprobe, ['-v','error','-select_streams','a:0','-show_entries','stream=codec_name','-of','csv=p=0',manifest[name]!]).toString().trim();
      expect(stream).toBe('aac');
    }
    if (name === 'endpoint_tie') {
      const prior=rgb(combined!.path,2.9,100,100), endpoint=rgb(combined!.path,3,100,100), later=rgb(combined!.path,4,100,100);
      expect(prior.reduce((a,b)=>a+b,0)).toBeGreaterThan(600);
      expect(endpoint[1]).toBeGreaterThan(endpoint[0]+40); expect(later[1]).toBeGreaterThan(later[0]+40);
    }
    if (name === 'timestamp_gap') {
      const wav=outputs.find(o => o.kind === 'audio' && o.participantId === 'a')!.path;
      const pcm=execFileSync(ffmpeg, ['-v','error','-i',wav,'-f','s16le','-ac','1','-ar','48000','-']);
      const peak=(start:number,end:number)=>{ let p=0; for(let i=Math.round(start*48000);i<Math.round(end*48000);i++) p=Math.max(p,Math.abs(pcm.readInt16LE(i*2))); return p; };
      expect(peak(.5,1.5)).toBeGreaterThan(500); expect(peak(2.2,2.8)).toBeLessThan(100); expect(peak(3.2,3.8)).toBeGreaterThan(500);
    }
    ledgers[name] = outputs.map(({path, ...rest}) => ({ ...rest, path: path.split('/').pop() }));
    if (name === 'ties') {
      const solo = rgb(combined!.path, 1, 100, 100), overlap = rgb(combined!.path, 4, 100, 100);
      expect(solo[0]).toBeGreaterThan(solo[2] + 40);
      expect(overlap.reduce((a,b)=>a+b,0)).toBeLessThan(150);
    }
    if (name === 'boundaries') {
      const before = rgb(combined!.path, 1, 100, 100), during = rgb(combined!.path, 4, 100, 100), after = rgb(combined!.path, 6, 100, 100);
      expect(during.reduce((a,b)=>a+b,0)).toBeGreaterThan(600);
      expect(before.reduce((a,b)=>a+b,0)).toBeLessThan(300); expect(after.reduce((a,b)=>a+b,0)).toBeLessThan(300);
    }
    if (name === 'gaps') {
      const wav = outputs.find(o => o.kind === 'audio' && o.participantId === 'a')!.path;
      const pcm = execFileSync(ffmpeg, ['-v','error','-i',wav,'-f','s16le','-ac','1','-ar','48000','-']);
      const peak = (start: number, end: number) => { let p=0; for(let i=Math.round(start*48000);i<Math.round(end*48000);i++) p=Math.max(p,Math.abs(pcm.readInt16LE(i*2))); return p; };
      expect(peak(.5,1.5)).toBeGreaterThan(500); expect(peak(3,3.5)).toBeLessThan(100); expect(peak(4.5,5.5)).toBeGreaterThan(500);
    }
    if (name === 'rejoin') {
      const merged = outputs.find(o => o.kind === 'video' && o.participantId === 'a')!.path;
      const first=rgb(merged,1,600,300), overlap=rgb(merged,2.5,600,300), second=rgb(merged,4,600,300);
      expect(first[0]).toBeGreaterThan(first[2]+60); expect(second[2]).toBeGreaterThan(second[0]+60); expect(overlap[0]).toBeGreaterThan(60); expect(overlap[2]).toBeGreaterThan(60);
    }
    if (name === 'effects') {
      const rendered=outputs.find(o => o.kind === 'video' && o.participantId === 'a')!.path;
      const p=rgb(rendered,1,200,200); expect(Math.max(...p)-Math.min(...p)).toBeLessThan(15);
      const unblurred = input.map(t => t.trackId === 'av' ? { ...t, filters: { ...NO_FILTERS, look: 'mono' as const }, mask: undefined } : t);
      const reference = await renderRecording(unblurred, { ffmpeg, ffprobe, workDir: join(out, 'effects-reference'), durationMs: 7000, videoQuality: process.env.G3_FULL_SIZE === '1' ? '1080p' : '720p', frameRate: '24', videoEncoder: 'libx264', font: null });
      const ref = reference.find(o => o.kind === 'video' && o.participantId === 'a')!.path;
      const digest = (path: string) => execFileSync(ffmpeg, ['-v','error','-ss','1','-i',path,'-frames:v','1','-f','framemd5','-']).toString();
      expect(digest(rendered), 'mask blur changes the picture').not.toEqual(digest(ref));
    }
  }
  const frame = (path: string) => execFileSync(ffmpeg, ['-v','error','-ss','1','-i',path,'-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','-'], { maxBuffer: 8 * 1024 * 1024 });
  expect(frame(manifest.labels!).equals(frame(manifest.boundaries!)), 'name labels alter the grid before the screen starts').toBe(false);
  expect(frame(manifest.speaker_labels!).equals(frame(manifest.ties!)), 'speaker name changes the full-frame shot').toBe(false);
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest,null,2));
  writeFileSync(join(out, 'ledger.json'), JSON.stringify(ledgers,null,2));
}, 600_000);
