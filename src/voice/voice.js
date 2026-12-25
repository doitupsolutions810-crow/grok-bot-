// Grok Voice equivalent, fully local.
// STT — two real backends, tried in order:
//   1. WHISPER_URL: the full-profile Whisper sidecar (whisper-asr-webservice,
//      POST /asr multipart, output=json)
//   2. a local whisper-cli binary (setups with whisper.cpp installed)
// TTS — the piper binary when installed (PIPER_CMD overrides the path);
// resolves {ok:false, error} instead of throwing so /voice/tts degrades
// gracefully instead of 500ing.
import { spawn } from "node:child_process";
import { writeFileSync, unlinkSync, mkdirSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { registerAudioAsset } from "../agents/assets.js";

const WHISPER_URL = (process.env.WHISPER_URL || "").replace(/\/+$/, "");
const PIPER_CMD = process.env.PIPER_CMD || "piper";

async function transcribeHttp(wavBuffer) {
  const form = new FormData();
  form.append("audio_file", new Blob([wavBuffer]), "audio.wav");
  const res = await fetch(`${WHISPER_URL}/asr?output=json`, { method: "POST", body: form });
  if (!res.ok) throw new Error(`whisper http ${res.status}`);
  const out = await res.json();
  return String(out.text || "");
}

async function transcribeLocal(wavBuffer) {
  // one temp file per request: a shared /tmp/in.wav let concurrent requests read each other's audio
  const file = `${tmpdir()}/stt-${randomUUID()}.wav`;
  writeFileSync(file, wavBuffer);
  try {
    return await new Promise((resolve, reject) => {
      const p = spawn("whisper-cli", ["-m", "/models/whisper-base.bin", "-f", file, "-nt"]);
      let out = "";
      p.stdout.on("data", d => out += d);
      p.on("close", () => resolve(out.trim()));
      p.on("error", reject);
    });
  } finally {
    try { unlinkSync(file); } catch { /* already gone */ }
  }
}

export async function transcribe(wavBuffer) {
  if (!wavBuffer?.length) throw new Error("empty audio");
  if (WHISPER_URL) {
    try { return await transcribeHttp(wavBuffer); }
    catch (e) { console.warn("[voice] whisper sidecar failed, trying local backend:", e.message); }
  }
  try { return await transcribeLocal(wavBuffer); }
  catch {
    throw new Error("no STT backend available: set WHISPER_URL (full profile) or install whisper.cpp");
  }
}

function piperSampleRate(voice) {
  const configured = Number(process.env.PIPER_SAMPLE_RATE);
  if (Number.isInteger(configured) && configured >= 8000 && configured <= 96000) return configured;
  try {
    const config = JSON.parse(readFileSync(`/voices/${voice}.onnx.json`, "utf8"));
    const rate = Number(config?.audio?.sample_rate);
    if (Number.isInteger(rate) && rate >= 8000 && rate <= 96000) return rate;
  } catch {}
  return 22050;
}

function pcmWavHeader(dataBytes, sampleRate) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(dataBytes + 36, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // 16-bit mono
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

export async function speak(text, voice = "en_US-lessac-medium") {
  if (typeof voice !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(voice)) return { ok: false, error: "bad voice name" };
  if (typeof text !== "string" || !text.trim()) return { ok: false, error: "text required" };
  if (text.length > 20_000) return { ok: false, error: "text is longer than 20000 characters" };

  const outputRoot = path.resolve(process.env.OUTPUT_DIR || "/output");
  const filename = `tts-${randomUUID()}.wav`;
  const fullPath = path.join(outputRoot, filename);
  const maxRawBytes = 64 * 1024 * 1024;
  const sampleRate = piperSampleRate(voice);

  return await new Promise(resolve => {
    const p = spawn(PIPER_CMD, ["--model", `/voices/${voice}.onnx`, "--output-raw"]);
    const chunks = [];
    let bytes = 0;
    let tooLarge = false;
    let timedOut = false;
    let settled = false;
    const timeoutMsRaw = Number(process.env.PIPER_TIMEOUT_MS || 120000);
    const timeoutMs = Number.isInteger(timeoutMsRaw) && timeoutMsRaw >= 1000
      ? Math.min(timeoutMsRaw, 600000) : 120000;
    const timeout = setTimeout(() => {
      timedOut = true;
      try { p.kill("SIGKILL"); } catch {}
    }, timeoutMs);
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(result);
    };

    p.stdout.on("data", chunk => {
      if (tooLarge) return;
      bytes += chunk.length;
      if (bytes > maxRawBytes) {
        tooLarge = true;
        chunks.length = 0;
        p.kill("SIGKILL");
        return;
      }
      chunks.push(chunk);
    });
    p.on("error", error => finish({
      ok: false, tts: "none",
      error: `TTS unavailable (${PIPER_CMD} not installed): ${error.message}`,
    }));
    p.on("close", async code => {
      if (settled) return;
      if (timedOut) return finish({ ok: false, tts: "piper", error: `Piper exceeded the ${timeoutMs} ms timeout` });
      if (tooLarge) return finish({ ok: false, tts: "piper", error: "generated audio exceeded the 64 MiB limit" });
      if (code !== 0) return finish({ ok: false, tts: "piper", error: `piper exited with code ${code}` });
      if (!bytes || bytes % 2 !== 0) return finish({ ok: false, tts: "piper", error: "piper returned empty or malformed PCM audio" });

      let created = false;
      try {
        mkdirSync(outputRoot, { recursive: true, mode: 0o700 });
        const rootStat = lstatSync(outputRoot);
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory())
          throw new Error("audio output directory must be a real directory");
        const wav = Buffer.concat([pcmWavHeader(bytes, sampleRate), ...chunks], bytes + 44);
        writeFileSync(fullPath, wav, { flag: "wx", mode: 0o600 });
        created = true;
        const asset = await registerAudioAsset({
          filename, owner: "local-api", sensitivity: "private",
          provenance: { provider: "piper", voice, sample_rate: sampleRate, encoding: "pcm_s16le", channels: 1 },
        });
        finish({ ok: true, tts: "piper", voice, asset });
      } catch (error) {
        if (created) { try { rmSync(fullPath, { force: true }); } catch {} }
        finish({ ok: false, tts: "piper", error: `audio asset registration failed: ${String(error?.message || error).slice(0, 300)}` });
      }
    });
    p.stdin.on("error", () => {});
    p.stdin.end(text);
  });
}
