import { describe, expect, it } from 'vitest';
import { NO_FILTERS } from '@tapry/shared';
import { buildOutputRecipes, effectiveEffects, type TrackInput } from '../src/pipeline.js';

const track = (trackId: string, kind: TrackInput['kind'], extra: Partial<TrackInput> = {}): TrackInput => ({ trackId, participantId: 'p', participantName: 'Person', kind, rawPath: trackId, offsetMs: 0, ...extra });

describe('render contracts', () => {
  it('keeps legacy filters and their mask together, without synthesizing settings', () => {
    const mask = { rawPath: 'mask', offsetMs: 25 };
    const filters = { ...NO_FILTERS, background: 'blur' as const };
    expect(effectiveEffects(track('v', 'video', { filters, mask }))).toEqual({ mode: 'legacy', filters, mask });
    expect(effectiveEffects(track('raw', 'video'))).toEqual({ mode: 'legacy', filters: undefined, mask: undefined });
  });
  it('chooses timed spans and timed masks when spans are present', () => {
    const filterSpans = [{ fromMs: 10, toMs: 300, filters: { ...NO_FILTERS, background: 'blur' as const } }];
    const masks = [{ rawPath: 'm', offsetMs: 0 }];
    expect(effectiveEffects(track('v', 'video', { filterSpans, masks, filters: NO_FILTERS, mask: { rawPath: 'legacy', offsetMs: 0 } }))).toEqual({ mode: 'timeline', spans: filterSpans, masks });
    expect(effectiveEffects(track('v', 'video', { filterSpans: [] })).mode).toBe('legacy');
  });
  it('preserves overlapping rejoins in input order and keeps other outputs separate', () => {
    const a = track('a', 'video', { offsetMs: 0, endOffsetMs: 3000 });
    const b = track('b', 'video', { offsetMs: 2000 });
    const other = track('c', 'audio');
    expect(buildOutputRecipes([a, other, b])).toEqual([{ participantId: 'p', kind: 'video', pieces: [a, b], fileName: 'Person - video.mp4', contentType: 'video/mp4', mergePieces: true }, { participantId: 'p', kind: 'audio', pieces: [other], fileName: 'Person - audio.wav', contentType: 'audio/wav', mergePieces: false }]);
    expect(buildOutputRecipes([other, b])).toEqual([{ participantId: 'p', kind: 'audio', pieces: [other], fileName: 'Person - audio.wav', contentType: 'audio/wav', mergePieces: false }, { participantId: 'p', kind: 'video', pieces: [b], fileName: 'Person - video.mp4', contentType: 'video/mp4', mergePieces: false }]);
  });
});
