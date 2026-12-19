import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/server/config";

const base = { S3_BUCKET: "b", S3_ACCESS_KEY_ID: "k", S3_SECRET_ACCESS_KEY: "s" };

describe("transcription configuration", () => {
  it("keeps whisper-cli as the default when a model is configured", () => {
    const worker = loadConfig({ ...base, WHISPER_MODEL: "/models/base.bin" }).worker;
    expect(worker.httpAsr).toBeUndefined();
    expect(worker.whisper).toMatchObject({ whisper: "whisper-cli", model: "/models/base.bin" });
    expect(loadConfig(base).worker.whisper).toBeUndefined();
  });

  it("selects HTTP ASR independently of the whisper model", () => {
    const worker = loadConfig({
      ...base,
      WHISPER_MODEL: "/models/base.bin",
      TRANSCRIBE_BACKEND: "http",
      TRANSCRIBE_URL: "http://[::1]:18580/v1/audio/transcriptions",
      TRANSCRIBE_LANGUAGE: "hi",
      TRANSCRIBE_TIMEOUT_MS: "2000",
    }).worker;
    expect(worker.whisper).toBeUndefined();
    expect(worker.httpAsr).toEqual({
      backend: "http", url: "http://[::1]:18580/v1/audio/transcriptions",
      model: "qwen3-asr", language: "hi", requestTimeoutMs: 2000,
    });
  });

  it("allows 150 seconds for a cold HTTP ASR request by default", () => {
    const worker = loadConfig({
      ...base,
      TRANSCRIBE_BACKEND: "http",
      TRANSCRIBE_URL: "http://127.0.0.1:18580/v1/audio/transcriptions",
    }).worker;
    expect(worker.httpAsr?.requestTimeoutMs).toBe(150_000);
  });

  it.each([undefined, "http://192.0.2.2/transcribe"])("rejects HTTP config with URL %s", (url) => {
    expect(() => loadConfig({ ...base, TRANSCRIBE_BACKEND: "http", TRANSCRIBE_URL: url })).toThrow(/TRANSCRIBE_URL/);
  });
});
