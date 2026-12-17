import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { transcribeAudio, type HttpAsrOptions } from "../src/transcribe.js";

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

  function json(res: ServerResponse, text: string) {
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ text, timing: {} }));
  }

  async function audio(seconds = 1) {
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
    // Mark each second in the samples so chunk starts can be verified independently of cues.
    for (let second = 0; second < seconds; second++) wav.writeInt16LE(second, 44 + second * 32_000);
    const path = join(dir, "source.wav");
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

  it("times out an incomplete response body, with bounded retries", async () => {
    const url = await listen((res) => res.writeHead(200).write('{"text":'));
    await expect(run(await audio(), url, { requestTimeoutMs: 100 })).rejects.toThrow(/timed out/i);
    expect(requests).toHaveLength(3);
  });

  it("returns no segments and sends no request for a zero-sample track", async () => {
    await expect(run(await audio(0), await listen())).resolves.toMatchObject({ language: null, segments: [] });
    expect(requests).toHaveLength(0);
  });

  it("chunks a 12-minute track on the original timeline and removes boundary duplicates", async () => {
    const url = await listen((res, count) => json(res, count === 1 ? "opening Shared Phrase." : `shared phrase, window number ${count} ends Shared Phrase.`));
    const result = await run(await audio(720), url);
    expect(requests).toHaveLength(25);
    expect(result.segments).toHaveLength(25);
    expect(result.segments[0]).toEqual({ startMs: 0, endMs: 30_000, text: "opening Shared Phrase." });
    expect(result.segments[1]).toEqual({ startMs: 30_000, endMs: 59_000, text: "window number 2 ends Shared Phrase." });
    expect(result.segments.at(-1)).toEqual({ startMs: 697_000, endMs: 720_000, text: "window number 25 ends Shared Phrase." });
    for (const [index, req] of requests.entries()) {
      const file = (await req.formData()).get("file") as File;
      const wav = Buffer.from(await file.arrayBuffer());
      expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
      expect(wav.readUInt32LE(24)).toBe(16_000);
      expect(wav.readUInt16LE(22)).toBe(1);
      expect(wav.readInt16LE(44)).toBe(index * 29);
      expect(wav.readUInt32LE(40)).toBe(Math.min(30, 720 - index * 29) * 32_000);
    }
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
