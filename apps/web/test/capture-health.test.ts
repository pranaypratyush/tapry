import { describe, expect, it, vi } from "vitest";
import { CaptureHealth, setCallSenderLoad } from "../src/lib/client/capture-health";

describe("capture health", () => {
  it("reduces call load gradually and restores it only after sustained recovery", () => {
    const health = new CaptureHealth();
    expect(health.observe(4, 30)).toEqual({ low: true, level: 0 });
    expect(health.observe(4, 30)).toEqual({ low: true, level: 1 });
    expect(health.observe(4, 30)).toEqual({ low: true, level: 1 });
    expect(health.observe(4, 30)).toEqual({ low: true, level: 2 });
    expect(health.observe(null, 30)).toEqual({ low: null, level: 2 });
    expect(health.observe(30, 30)).toEqual({ low: false, level: 2 });
    expect(health.observe(30, 30)).toEqual({ low: false, level: 2 });
    expect(health.observe(30, 30)).toEqual({ low: false, level: 1 });
    for (let n = 0; n < 3; n++) health.observe(30, 30);
    expect(health.level).toBe(0);
  });

  it("updates only call sender encoding and reports a rejected change", async () => {
    const setParameters = vi.fn().mockResolvedValue(undefined);
    const sender = { getParameters: () => ({ encodings: [{ active: true }] }), setParameters };
    expect(await setCallSenderLoad(sender as unknown as RTCRtpSender, 1)).toBe(true);
    expect(setParameters).toHaveBeenCalledWith({ encodings: [{ active: true, maxFramerate: 12, maxBitrate: 300_000 }] });
    setParameters.mockRejectedValueOnce(new Error("not supported"));
    expect(await setCallSenderLoad(sender as unknown as RTCRtpSender, 2)).toBe(false);
  });
});
