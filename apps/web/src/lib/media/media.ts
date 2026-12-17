// Pure green-room logic: no React, no live devices. Unit-tested in test/media.test.ts.
import { translate, type MessageKey, type Vars } from "@/lib/i18n";
import { pickMimeType } from "@tapry/recorder";
import type { StudioSettings } from "@tapry/shared";
import { videoTier } from "@tapry/shared";

// ── Capture constraints ──────────────────────────────────────────────────────

export interface DeviceChoice {
  audioDeviceId?: string;
  videoDeviceId?: string;
  cameraOff?: boolean;
  /** This join only. The studio request is tried first on the next visit. */
  cameraQuality?: "720p" | "1080p";
  /** Guest says they're on headphones: no echo to cancel, so skip processing for cleaner audio. */
  headphones: boolean;
}

export function buildConstraints(settings: StudioSettings, choice: DeviceChoice): MediaStreamConstraints {
  // "ideal": the camera gives its closest. In a 4K studio a Full HD webcam simply delivers Full HD.
  const { width, height } = videoTier(choice.cameraQuality ?? settings.videoQuality);
  // Browser voice processing helps on speakers but colors the sound; podcasters fix the rest in post.
  const processing = settings.echoCancellation && !choice.headphones;
  return {
    audio: {
      ...(choice.audioDeviceId ? { deviceId: { exact: choice.audioDeviceId } } : {}),
      sampleRate: { ideal: 48_000 },
      channelCount: { ideal: 1 },
      echoCancellation: processing,
      noiseSuppression: processing,
      autoGainControl: false, // AGC pumps levels up and down mid-sentence
    },
    video: choice.cameraOff || settings.audioOnly
      ? false
      : {
          ...(choice.videoDeviceId ? { deviceId: { exact: choice.videoDeviceId } } : {}),
          width: { ideal: width },
          height: { ideal: height },
          // The nearest whole rate to the studio's; the finished files are made at exactly that rate.
          frameRate: { ideal: Math.round(requestedCameraRate(settings)), max: 30 },
        },
  };
}

export function requestedCameraRate(settings: StudioSettings): number {
  return Number(settings.frameRate);
}

export function smallerCameraModes(quality: StudioSettings["videoQuality"], width: number, height: number) {
  const tiers = quality === "2160p" ? ["1080p", "720p"] as const : quality === "1080p" ? ["720p"] as const : [];
  return tiers.filter(tier => {
    const size = videoTier(tier);
    return size.width <= width && size.height <= height;
  });
}

const WIDE = 16 / 9;
const WIDE_SIZES: Array<[number, number]> = [
  [3840, 2160],
  [2560, 1440],
  [1920, 1080],
];

/**
 * A 4K studio asks every camera for 3840×2160 and takes its closest. For a camera without 4K,
 * "closest" is often its tallest mode, which on many webcams is a 4:3 one cut from the middle
 * of the sensor: shown in a widescreen tile it looks zoomed in, and so would the file. So when
 * a request above Full HD comes back in another shape than 16:9, ask again for the largest
 * widescreen size the camera says it has (Full HD when it doesn't say).
 * Returns the size to ask for, or null when the picture is fine as it is.
 */
export function widescreenRequest(
  asked: { height: number },
  got: { width?: number; height?: number },
  caps: { width?: { max?: number }; height?: { max?: number } } | null,
): { width: number; height: number } | null {
  if (asked.height <= 1080 || !got.width || !got.height) return null;
  if (Math.abs(got.width / got.height - WIDE) < 0.03) return null;
  const maxW = caps?.width?.max ?? 0;
  const maxH = caps?.height?.max ?? 0;
  const [width, height] = WIDE_SIZES.find(([w, h]) => w <= maxW && h <= maxH && h <= asked.height) ?? WIDE_SIZES.at(-1)!;
  return { width, height };
}

/** Same constraints without pinned device ids: the fallback when a saved device has gone away. */
export function withoutDeviceIds(c: MediaStreamConstraints): MediaStreamConstraints {
  const strip = (t: boolean | MediaTrackConstraints | undefined) => {
    if (typeof t !== "object") return t;
    const { deviceId: _ignored, ...rest } = t;
    return rest;
  };
  return { audio: strip(c.audio), video: strip(c.video) };
}

// ── Errors ───────────────────────────────────────────────────────────────────

export interface MediaProblem {
  title: string;
  help: string;
  /** Which problem, for the guest pages' other languages ("media.<code>.title" / ".help"). */
  code: "blocked" | "notFound" | "gone" | "busy" | "unsupported" | "other";
  /** A pinned device id no longer matches anything: retry with defaults. */
  retryWithDefaults?: boolean;
}

export function describeMediaError(err: unknown): MediaProblem {
  const name = (err as { name?: string })?.name ?? "";
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return {
        code: "blocked",
        title: "Camera and microphone are blocked",
        help: "Click the camera icon in the address bar, allow access for this site, then press Try again.",
      };
    case "NotFoundError":
      return {
        code: "notFound",
        title: "No microphone found",
        help: "Plug in a microphone or headset, then press Try again.",
      };
    case "OverconstrainedError":
      return {
        code: "gone",
        title: "That device isn't available anymore",
        help: "Switching back to your default camera and microphone.",
        retryWithDefaults: true,
      };
    case "NotReadableError":
    case "AbortError":
      return {
        code: "busy",
        title: "Your camera or microphone is busy",
        help: "Another app (Zoom, Teams, FaceTime…) may be using it. Close that app, then press Try again.",
      };
    default:
      if (typeof navigator !== "undefined" && !navigator.mediaDevices?.getUserMedia) {
        return {
          code: "unsupported",
        title: "This browser can't record",
          help: "Open this link in a current version of Chrome, Edge, Firefox or Safari, over https.",
        };
      }
      return { code: "other", title: "Couldn't start your camera or microphone", help: "Press Try again, or reload the page." };
  }
}

// ── Mic level ────────────────────────────────────────────────────────────────

const FLOOR_DB = -100;

const toDb = (x: number) => Math.max(FLOOR_DB, 20 * Math.log10(Math.max(x, 1e-10)));

/** RMS and peak level of a block of samples (-1..1), in dBFS. */
export function measureLevel(samples: Float32Array): { rmsDb: number; peakDb: number } {
  let sum = 0;
  let peak = 0;
  for (const s of samples) {
    sum += s * s;
    const a = Math.abs(s);
    if (a > peak) peak = a;
  }
  return { rmsDb: toDb(Math.sqrt(sum / (samples.length || 1))), peakDb: toDb(peak) };
}

export type LevelState = "silent" | "quiet" | "good" | "clipping";

/**
 * Judge the mic from recent history, not one block: people pause between words.
 * `loudestRmsDb` is the highest RMS over the last few seconds; `peakDb` the highest peak.
 */
export function classifyLevel(loudestRmsDb: number, peakDb: number): LevelState {
  if (peakDb > -1) return "clipping";
  if (loudestRmsDb < -60) return "silent";
  if (loudestRmsDb < -38) return "quiet";
  return "good";
}

export const LEVEL_ADVICE: Record<LevelState, string> = {
  silent: "We can't hear you. Say something, or pick another microphone.",
  quiet: "You're a bit quiet. Move closer to the mic or turn up its input level.",
  good: "Sounds good.",
  clipping: "Too loud, the sound is distorting. Move back a little or lower the input level.",
};

export const METER_RELEASE_DB_PER_S = 24;

/** Next meter reading: jumps up to a louder level at once, falls at most METER_RELEASE_DB_PER_S. */
export function meterRelease(previousDb: number, currentDb: number, elapsedMs: number) {
  return Math.max(currentDb, previousDb - (METER_RELEASE_DB_PER_S * elapsedMs) / 1000);
}

/** Map dBFS to 0..1 for a meter bar (-60 dB = empty). */
export function meterFraction(db: number) {
  return Math.min(1, Math.max(0, (db + 60) / 60));
}

// ── Headphones ───────────────────────────────────────────────────────────────

const HEADPHONE_WORDS = /head(phone|set)|earphone|earbud|\bbuds\b|airpods|earpods|beats|bose|jabra|wh-1000|wf-1000|shokz/i;

/** Best-effort guess from an audio output label. Browsers can't tell for sure; guests confirm. */
export function looksLikeHeadphones(label: string | undefined) {
  return !!label && HEADPHONE_WORDS.test(label) && !/speaker/i.test(label);
}

// ── Browser checks ───────────────────────────────────────────────────────────

export interface Check {
  id: string;
  tone: "ok" | "warn" | "danger";
  /** In English: what the host gets when a guest sends their tech check. */
  label: string;
  /** The same as a message of the guest pages' languages, for showing it to the guest. */
  msg?: [key: MessageKey, vars?: Vars];
}

export interface BrowserEnv {
  isSecureContext: boolean;
  hasMediaRecorder: boolean;
  isTypeSupported: (type: string) => boolean;
  hasIndexedDB: boolean;
  userAgent: string;
}

export function currentBrowserEnv(): BrowserEnv {
  const MR = typeof MediaRecorder === "undefined" ? undefined : MediaRecorder;
  return {
    isSecureContext: window.isSecureContext,
    hasMediaRecorder: !!MR,
    isTypeSupported: (t) => !!MR?.isTypeSupported(t),
    hasIndexedDB: typeof indexedDB !== "undefined",
    userAgent: navigator.userAgent,
  };
}

export function browserChecks(env: BrowserEnv): Check[] {
  const checks: Check[] = [];
  if (!env.isSecureContext) {
    checks.push({ id: "https", tone: "danger", label: "This page must be opened over https to use your camera.", msg: ["chk.https"] });
  }
  if (!env.hasMediaRecorder) {
    checks.push({ id: "recorder", tone: "danger", label: "This browser can't record. Use Chrome, Edge, Firefox or Safari.", msg: ["chk.noRecorder"] });
  } else {
    let format: string | undefined;
    try {
      format = pickMimeType("video", env.isTypeSupported).split(";")[0];
    } catch {
      checks.push({ id: "recorder", tone: "danger", label: "This browser can't record video. Try Chrome or Edge.", msg: ["chk.noVideo"] });
    }
    if (format) {
      try {
        pickMimeType("audio", env.isTypeSupported);
        checks.push({ id: "recorder", tone: "ok", label: `Recording supported (${format})`, msg: ["chk.recorderOk", { format }] });
      } catch {
        checks.push({ id: "recorder", tone: "danger", label: "This browser can't record in a supported audio format. Try Chrome or Edge.", msg: ["chk.noAudio"] });
      }
    }
  }
  checks.push(
    env.hasIndexedDB
      ? { id: "storage-api", tone: "ok", label: "Local backup storage available", msg: ["chk.storageOk"] }
      : {
          id: "storage-api",
          tone: "danger",
          label: "Browser storage is blocked (private window?). Your recording can't be protected against crashes.",
          msg: ["chk.storageBlocked"],
        },
  );
  if (/Android|iPhone|iPad|Mobile/i.test(env.userAgent)) {
    checks.push({
      id: "mobile",
      tone: "warn",
      label: "On a phone, keep this tab open and the screen on: recording stops in the background. A computer is more reliable.",
      msg: ["chk.mobile"],
    });
  }
  return checks;
}

export function storageCheck(freeBytes: number | null, ok: boolean): Check {
  if (freeBytes === null) return { id: "disk", tone: "ok", label: "Disk space: couldn't check", msg: ["chk.diskUnknown"] };
  const gb = (freeBytes / 1024 ** 3).toFixed(1);
  return ok
    ? { id: "disk", tone: "ok", label: `${gb} GB free for the local backup`, msg: ["chk.diskOk", { gb }] }
    : {
        id: "disk",
        tone: "warn",
        label: `Only ${gb} GB free. Long recordings may not fit if your upload is slow. Free up some space.`,
        msg: ["chk.diskLow", { gb }],
      };
}

export function networkCheck(rttMs: number | null): Check {
  if (rttMs === null) return { id: "network", tone: "danger", label: "Can't reach the server. Check your connection.", msg: ["chk.netNone"] };
  if (rttMs > 3000) {
    // The midpoint estimate can be off by half the round trip if delay is all in one direction.
    const vars = { ms: rttMs, syncMs: Math.ceil(rttMs / 2) };
    return { id: "network", tone: "warn", label: translate("en", "chk.netSlowSync", vars), msg: ["chk.netSlowSync", vars] };
  }
  if (rttMs > 400) {
    return {
      id: "network",
      tone: "warn",
      label: `Slow connection (${rttMs} ms). The call may lag; your recording is still saved at full quality.`,
      msg: ["chk.netSlow", { ms: rttMs }],
    };
  }
  return { id: "network", tone: "ok", label: `Connection OK (${rttMs} ms)`, msg: ["chk.netOk", { ms: rttMs }] };
}
