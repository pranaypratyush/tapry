export const CALL_VIDEO_ENCODING = { maxFramerate: 24, maxBitrate: 600_000 };

/** Low capture cadence is evidence of a symptom, not its cause. */
export class CaptureHealth {
  level: 0 | 1 | 2 = 0;
  private lowSamples = 0;
  private healthySamples = 0;

  observe(fps: number | null, requested: number): { low: boolean | null; level: 0 | 1 | 2 } {
    if (fps === null || !Number.isFinite(fps) || fps < 0 || !Number.isFinite(requested) || requested <= 0) {
      this.lowSamples = 0; this.healthySamples = 0;
      return { low: null, level: this.level };
    }
    const low = fps < requested / 2;
    if (low) {
      this.healthySamples = 0;
      if (++this.lowSamples >= 2) {
        this.level = Math.min(2, this.level + 1) as 0 | 1 | 2;
        this.lowSamples = 0;
      }
    } else {
      this.lowSamples = 0;
      if (++this.healthySamples >= 3) {
        this.level = Math.max(0, this.level - 1) as 0 | 1 | 2;
        this.healthySamples = 0;
      }
    }
    return { low, level: this.level };
  }
}

/** Limit only the outgoing call sender. The original capture track is never changed. */
export async function setCallSenderLoad(sender: RTCRtpSender, level: 0 | 1 | 2): Promise<boolean> {
  try {
    const params = sender.getParameters();
    if (!params.encodings?.length) return false;
    const rates = [CALL_VIDEO_ENCODING, { maxFramerate: 12, maxBitrate: 300_000 }, { maxFramerate: 6, maxBitrate: 150_000 }];
    for (const encoding of params.encodings) Object.assign(encoding, rates[level]);
    await sender.setParameters(params);
    return true;
  } catch { return false; }
}
