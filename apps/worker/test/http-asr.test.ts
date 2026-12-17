import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mergeSpeakers, toDocx, toSrt, toTxt, toVtt, transcribeAudio, type HttpAsrOptions } from "../src/transcribe.js";

describe("local HTTP ASR", () => {
  let dir: string;
  let server: Server | undefined;
  let requests: Request[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tapry-asr-test-"));
    requests = [];
  });

  afterEach(async () => {
    if (server?.listening) {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
    }
    await rm(dir, { recursive: true, force: true });
  });

  async function listen(handler: (res: ServerResponse, count: number) => void = (res) => json(res, "")) {
    server = createServer(async (req: IncomingMessage, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push(new Request(new URL(req.url!, "http://127.0.0.1"), {
        method: req.method, headers: { "content-type": req.headers["content-type"]! }, body: Buffer.concat(chunks),
      }));
      handler(res, requests.length);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected a TCP listener");
    return `http://127.0.0.1:${addr.port}/v1/audio/transcriptions`;
  }

  function json(res: ServerResponse, text: string, details = {}) {
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ text, timing: {}, ...details }));
  }

  async function audio(seconds = 1, regions: [number, number][] = [[0, seconds]], name = "source") {
    const bytes = seconds * 32_000;
    const wav = Buffer.alloc(44 + bytes);
    wav.write("RIFF");
    wav.writeUInt32LE(36 + bytes, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16_000, 24);
    wav.writeUInt32LE(32_000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(bytes, 40);
    for (const [start, end] of regions) {
      for (let i = start * 16_000; i < end * 16_000; i++) {
        wav.writeInt16LE(i % 40 < 20 ? 1200 : -1200, 44 + i * 2);
      }
    }
    // Mark each second in the samples so chunk starts can be verified independently of cues.
    for (let second = 0; second < seconds; second++) wav.writeInt16LE(second, 44 + second * 32_000);
    const path = join(dir, `${name}.wav`);
    await writeFile(path, wav);
    return path;
  }

  const run = (path: string, url: string, opts: Partial<HttpAsrOptions> = {}) =>
    transcribeAudio(path, { backend: "http", url, ffmpeg: "ffmpeg", ...opts });

  it("reports a refused connection on a closed local port", async () => {
    const url = await listen();
    server!.close();
    await once(server!, "close");
    await expect(run(await audio(), url)).rejects.toThrow(/ECONNREFUSED/);
  });

  it("rejects bad JSON without retrying", async () => {
    const url = await listen((res) => res.end("{oops"));
    await expect(run(await audio(), url)).rejects.toThrow(/invalid JSON/i);
    expect(requests).toHaveLength(1);
  });

  it("retries a 503 and returns the successful response", async () => {
    const url = await listen((res, count) => count === 1 ? res.writeHead(503).end() : json(res, "recovered"));
    await expect(run(await audio(), url)).resolves.toMatchObject({
      segments: [{ startMs: 0, endMs: 1000, text: "recovered" }], timing: "approximate",
    });
    expect(requests).toHaveLength(2);
  });

  it("times out an incomplete response body, without resubmitting active work", async () => {
    const url = await listen((res) => res.writeHead(200).write('{"text":'));
    await expect(run(await audio(), url, { requestTimeoutMs: 100 })).rejects.toThrow(/timed out/i);
    expect(requests).toHaveLength(1);
  });

  it("returns no segments and sends no request for a zero-sample track", async () => {
    await expect(run(await audio(0), await listen())).resolves.toMatchObject({ language: null, segments: [] });
    expect(requests).toHaveLength(0);
  });

  it("keeps 12-minute PCM offsets and limits each cue and upload", async () => {
    const url = await listen((res, count) => json(res, `window ${count}`));
    const result = await run(await audio(720), url);
    expect(requests).toHaveLength(90);
    expect(result.segments).toHaveLength(90);
    for (const [index, req] of requests.entries()) {
      const file = (await req.formData()).get("file") as File;
      const wav = Buffer.from(await file.arrayBuffer());
      const contextMs = index ? 320 : 0;
      expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
      expect(wav.readUInt32LE(24)).toBe(16_000);
      expect(wav.readUInt16LE(22)).toBe(1);
      expect(wav.readInt16LE(44 + contextMs * 32)).toBe(index * 8);
      expect(wav.readUInt32LE(40)).toBe((8000 + contextMs) * 32);
      expect(result.segments[index]).toEqual({
        startMs: index * 8000, endMs: (index + 1) * 8000, text: `window ${index + 1}`,
      });
    }
  });

  it("keeps alternating speakers in dialogue order with only their real overlap", async () => {
    const url = await listen((res, count) => json(res, ["First", "Third", "Second", "Fourth"][count - 1]!));
    const a = await run(await audio(28, [[2, 4], [20, 22]], "a"), url);
    const b = await run(await audio(28, [[10, 12], [21, 24]], "b"), url);
    const lines = mergeSpeakers([{ speaker: "A", ...a }, { speaker: "B", ...b }]);
    expect(lines.map(({ text, startMs, endMs }) => [text, startMs, endMs])).toEqual([
      ["First", 2000, 4000], ["Second", 10000, 12000], ["Third", 20000, 22000], ["Fourth", 21000, 24000],
    ]);
    for (const output of [toTxt(lines), Buffer.from(toDocx(lines, { title: "Dialogue" })).toString()]) {
      const order = ["First", "Second", "Third", "Fourth"].map((word) => output.indexOf(word));
      expect(order.every((offset, index) => offset >= 0 && (index === 0 || offset > order[index - 1]!))).toBe(true);
    }
    const expected = ["02.000 --> 00:00:04.000", "10.000 --> 00:00:12.000", "20.000 --> 00:00:22.000", "21.000 --> 00:00:24.000"];
    const timing = /\d\d:\d\d:(\d\d\.\d{3} --> \d\d:\d\d:\d\d\.\d{3})/g;
    expect([...toVtt(lines).matchAll(timing)].map((m) => m[1])).toEqual(expected);
    expect([...toSrt(lines).replaceAll(",", ".").matchAll(timing)].map((m) => m[1])).toEqual(expected);
  });

  it("uses details timestamps and removes only the repeated time span at a cut", async () => {
    const word = (text: string, start: number, end: number) =>
      ({ word: text, start_sample: start * 8, end_sample: end * 8 });
    const url = (await listen((res, count) => {
      const words = count === 1 ? [word("OK", 7700, 7900)] :
        [word("ओके", 20, 220), word("OK", 520, 680)];
      json(res, words.map((span) => span.word).join(" ") + ".", { words, sample_rate: 8000, language: "en" });
    })) + "/details";
    await expect(run(await audio(12), url)).resolves.toEqual({
      language: "en", timing: "engine", segments: [
        { text: "OK", startMs: 7700, endMs: 7900 }, { text: "OK", startMs: 8200, endMs: 8360 },
      ],
    });
  });

  it("trims a shared word when an aligned cue is followed by a text-only cue", async () => {
    const url = await listen((res, count) => {
      if (count === 1) {
        json(res, "Meet.", { words: [{ word: "Meet", start_sample: 121600, end_sample: 126400 }], sample_rate: 16000 });
      } else {
        json(res, "meet again");
      }
    });
    const { segments } = await run(await audio(10), url + "/details");
    expect(segments.map((s) => s.text)).toEqual(["Meet", "again"]);
  });

  it.each([
    { prior: [112000, 120000], partial: [], label: "disjoint previous word" },
    { prior: [121600, 127000], partial: [{ word: "No", start_sample: 7000, end_sample: 12000 }], label: "disjoint partial alignment" },
    { prior: [112000, 120000], partial: [{ word: "No", start_sample: 7000, end_sample: 12000 }], label: "both disjoint" },
  ])("keeps the genuine repeat at a continuous cut ($label)", async ({ prior, partial }) => {
    const url = await listen((res, count) => {
      if (count === 1) {
        json(res, "Say no.", { sample_rate: 16000, words: [
          { word: "Say", start_sample: 96000, end_sample: 102400 },
          { word: "no.", start_sample: prior[0], end_sample: prior[1] },
        ] });
      } else {
        json(res, "No, धन्यवाद", { sample_rate: 16000, words: partial });
      }
    });
    const { segments, timing } = await run(await audio(10), url + "/details");
    expect(timing).toBe("approximate");
    expect(segments).toEqual([
      { text: "Say", startMs: 6000, endMs: 6400 },
      { text: "no.", startMs: prior[0]! / 16, endMs: prior[1]! / 16 },
      { text: "No, धन्यवाद", startMs: 8000, endMs: 10000 },
    ]);
  });

  it("publishes a word straddling a cut once and keeps its later repetition", async () => {
    const word = (text: string, start: number, end: number) =>
      ({ word: text, start_sample: start * 16, end_sample: end * 16 });
    const url = await listen((res, count) => {
      const words = count === 1 ? [word("boundary", 7900, 8000)] :
        [word("boundary", 220, 550), word("boundary", 760, 920)];
      json(res, words.map((span) => span.word).join(" "), { words, sample_rate: 16000 });
    });
    const { segments } = await run(await audio(10), url + "/details");
    expect(segments).toEqual([
      { text: "boundary", startMs: 7900, endMs: 8000 },
      { text: "boundary", startMs: 8440, endMs: 8600 },
    ]);
  });

  it.each([7860, 7870, 7880, 7890, 7900, 7910, 7920, 7930, 7940, 8000])(
    "keeps both aligned repetitions with the preceding word ending at %i ms",
    async (priorEnd) => {
      const word = (text: string, start: number, end: number, origin = 0) =>
        ({ word: text, start_sample: (start - origin) * 16, end_sample: (end - origin) * 16 });
      const url = await listen((res, count) => {
        const words = count === 1 ? [word("no", 7700, priorEnd)] : [
          word("no", 7700, 7900, 7680), word("no", 7900, 8200, 7680), word("thanks", 8450, 8800, 7680),
        ];
        json(res, words.map((span) => span.word).join(" "), { words, sample_rate: 16000 });
      });
      const result = await run(await audio(10), url + "/details");
      expect(result.timing).toBe("engine");
      expect(result.segments).toEqual([
        { text: "no", startMs: 7700, endMs: priorEnd },
        { text: "no", startMs: 8000, endMs: 8200 },
        { text: "thanks", startMs: 8450, endMs: 8800 },
      ]);
      expect(requests).toHaveLength(2);
    },
  );

  it("keeps both consecutive aligned cues without a same-speaker overlap", async () => {
    const url = await listen((res) => json(res, "One two", {
      sample_rate: 16000,
      words: [
        { word: "One", start_sample: 0, end_sample: 39680 },
        { word: "two", start_sample: 36800, end_sample: 48000 },
      ],
    }));
    const { segments } = await run(await audio(4), url + "/details");
    expect(segments).toEqual([
      { text: "One", startMs: 0, endMs: 2300 },
      { text: "two", startMs: 2300, endMs: 3000 },
    ]);
  });

  it("prefers valid segment sample offsets to energy bounds", async () => {
    const url = await listen((res) => json(res, "hello", {
      segments: [{ text: "hello", start_sample: 4000, end_sample: 8000 }], sample_rate: 16000,
    }));
    await expect(run(await audio(), url + "/details")).resolves.toMatchObject({
      segments: [{ text: "hello", startMs: 250, endMs: 500 }], timing: "engine",
    });
  });

  it("preserves Devanagari from the details endpoint without timings", async () => {
    const url = await listen((res, count) => json(res, count === 1 ? "नमस्ते, आप कैसे हैं?" : "फिर मिलेंगे।"));
    const result = await run(await audio(13, [[2, 11]]), url + "/details", { language: "hi" });
    expect(result).toEqual({ language: "hi", timing: "approximate", segments: [
      { text: "नमस्ते, आप कैसे हैं?", startMs: 2000, endMs: 10000 },
      { text: "फिर मिलेंगे।", startMs: 10000, endMs: 11000 },
    ] });
    expect(requests).toHaveLength(2);
  });

  it("keeps full text per chunk when details alignment omits Hindi words", async () => {
    const url = await listen((res, count) => {
      const word = { word: "Okay", start_sample: 1600, end_sample: 4800 };
      if (count === 1) {
        json(res, "Okay.", { words: [word], sample_rate: 16000 });
      } else {
        json(res, "Okay, आज बारिश है।", {
          words: [word],
          segments: [{ text: "Okay", start_sample: 1600, end_sample: 4800 }],
          sample_rate: 16000,
        });
      }
    });
    await expect(run(await audio(8, [[1, 2], [4, 6]]), url + "/details")).resolves.toMatchObject({
      timing: "approximate",
      segments: [
        { text: "Okay", startMs: 1100, endMs: 1300 },
        { text: "Okay, आज बारिश है।", startMs: 4000, endMs: 6000 },
      ],
    });
  });

  it("normalizes one text-only boundary token and preserves speech repeated across silence", async () => {
    const url = await listen((res, count) => json(res, ["Well HELLO!", "Ｈello, world again", "again today"][count - 1]!));
    const result = await run(await audio(12, [[0, 9], [10, 12]]), url);
    expect(result.segments.map((s) => s.text)).toEqual(["Well HELLO!", "world again", "again today"]);
    expect(result.timing).toBe("approximate");
  });

  it("keeps silent audio away from the engine", async () => {
    await expect(run(await audio(5, []), await listen())).resolves.toMatchObject({ segments: [] });
    expect(requests).toHaveLength(0);
  });

  it.each(["http://192.0.2.1/transcribe", "https://localhost/transcribe", "http://localhost.example/transcribe"])(
    "rejects %s before decoding audio", async (url) => {
      await expect(run(join(dir, "missing.wav"), url)).rejects.toThrow(/loopback HTTP/i);
    },
  );

  it("does not follow redirects", async () => {
    const url = await listen((res) => res.writeHead(307, { Location: "/different-endpoint" }).end());
    await expect(run(await audio(), url)).rejects.toThrow(/307/);
    expect(requests).toHaveLength(1);
  });

  it("uses the benchmark sidecar's language codes at /transcribe", async () => {
    const url = new URL(await listen((res) => json(res, "नमस्ते")));
    url.pathname = "/transcribe";
    await expect(run(await audio(), url.href, { language: "hi" })).resolves.toMatchObject({
      language: "hi", segments: [{ startMs: 0, endMs: 1000, text: "नमस्ते" }],
    });
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(new URL(req.url).pathname).toBe("/transcribe");
    expect((await req.formData()).get("language")).toBe("hi");
  });

  it.each([["auto", null], ["hi", "Hindi"], ["en", "English"]] as const)(
    "passes language hint %s using the multipart contract", async (language, wireLanguage) => {
      const result = await run(await audio(), await listen((res) => json(res, "speech")), { language, model: "test-asr" });
      expect(result.language).toBe(language === "auto" ? null : language);
      expect(requests).toHaveLength(1);
      const req = requests[0]!;
      expect(req.method).toBe("POST");
      expect(new URL(req.url).pathname).toBe("/v1/audio/transcriptions");
      const form = await req.formData();
      expect(form.get("language")).toBe(wireLanguage);
      expect(form.get("model")).toBe("test-asr");
    },
  );
});
