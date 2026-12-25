import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import { registerImageAsset, registerAudioAsset, registerVideoAsset, readAssetReference, verifyAssetContent } from "../../src/agents/assets.js";

const PNG_BYTES = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  Buffer.from("test-image-content"),
]);

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "grok-assets-root-"));
  const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), "grok-assets-index-"));
  fs.writeFileSync(path.join(root, "generated.png"), PNG_BYTES);
  return { root, registryDir, cleanup: () => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(registryDir, { recursive: true, force: true });
  } };
}

test("image asset registration writes a content-addressed reference without leaking the disk path", async () => {
  const f = fixture();
  try {
    const asset = await registerImageAsset({
      filename: "generated.png", owner: "image-agent", jobId: "job-42",
      agentId: "image-agent", sensitivity: "private",
      provenance: { provider: "comfyui", prompt_id: "prompt-42" },
      assetRoot: f.root, registryDir: f.registryDir,
    });
    assert.equal(asset.asset_version, "asset-reference/1");
    assert.match(asset.asset_id, /^[0-9a-f-]{36}$/);
    assert.equal(asset.sha256, crypto.createHash("sha256").update(PNG_BYTES).digest("hex"));
    assert.equal(asset.media_type, "image/png");
    assert.equal(asset.size_bytes, PNG_BYTES.length);
    assert.equal(asset.owner, "image-agent");
    assert.equal(asset.job_id, "job-42");
    assert.equal(asset.storage_uri, `/api/assets/${asset.asset_id}/content`);
    assert.equal(Object.hasOwn(asset, "storage_path"), false);

    const lookup = readAssetReference(asset.asset_id, { registryDir: f.registryDir });
    assert.deepEqual(lookup, asset);
    const verified = await verifyAssetContent(asset.asset_id, { registryDir: f.registryDir, assetRoot: f.root });
    assert.equal(verified.reference.asset_id, asset.asset_id);
    assert.deepEqual(verified.content, PNG_BYTES);
  } finally { f.cleanup(); }
});

test("image asset registration refuses traversal, invalid subfolders and unsupported media types", async () => {
  const f = fixture();
  try {
    await assert.rejects(registerImageAsset({ filename: "../secret.png", assetRoot: f.root, registryDir: f.registryDir }), /plain file name/);
    await assert.rejects(registerImageAsset({ filename: "generated.png", subfolder: "../private", assetRoot: f.root, registryDir: f.registryDir }), /unsafe path component/);
    fs.writeFileSync(path.join(f.root, "payload.txt"), "not an image");
    await assert.rejects(registerImageAsset({ filename: "payload.txt", assetRoot: f.root, registryDir: f.registryDir }), /unsupported media type/);
    fs.writeFileSync(path.join(f.root, "wrong.jpg"), PNG_BYTES);
    await assert.rejects(registerImageAsset({ filename: "wrong.jpg", assetRoot: f.root, registryDir: f.registryDir }), /do not match/);
    assert.equal(fs.readdirSync(f.registryDir).length, 0);
  } finally { f.cleanup(); }
});

test("image asset registration refuses symlinked target and symlinked directory components", async () => {
  const f = fixture();
  try {
    const outside = path.join(os.tmpdir(), `grok-asset-outside-${Date.now()}.png`);
    fs.writeFileSync(outside, "outside");
    fs.symlinkSync(outside, path.join(f.root, "linked.png"));
    await assert.rejects(registerImageAsset({ filename: "linked.png", assetRoot: f.root, registryDir: f.registryDir }), /single-link file/);
    fs.mkdirSync(path.join(f.root, "real-subdir"));
    fs.symlinkSync(path.join(f.root, "real-subdir"), path.join(f.root, "linked-dir"));
    await assert.rejects(registerImageAsset({ filename: "generated.png", subfolder: "linked-dir", assetRoot: f.root, registryDir: f.registryDir }), /real directories/);
    fs.rmSync(outside, { force: true });
  } finally { f.cleanup(); }
});

test("asset content verification detects files modified after registration", async () => {
  const f = fixture();
  try {
    const asset = await registerImageAsset({ filename: "generated.png", owner: "test", assetRoot: f.root, registryDir: f.registryDir });
    fs.writeFileSync(path.join(f.root, "generated.png"), "modified content");
    assert.equal(await verifyAssetContent(asset.asset_id, { registryDir: f.registryDir, assetRoot: f.root }), null);
  } finally { f.cleanup(); }
});

test("asset content verification rejects unknown and malformed asset identifiers", async () => {
  const f = fixture();
  try {
    assert.equal(readAssetReference("../../etc/passwd", { registryDir: f.registryDir }), null);
    assert.equal(await verifyAssetContent("not-a-uuid", { registryDir: f.registryDir, assetRoot: f.root }), null);
  } finally { f.cleanup(); }
});

test("image asset size cap is enforced before a reference is persisted", async () => {
  const f = fixture();
  const prior = process.env.ASSET_MAX_BYTES;
  try {
    process.env.ASSET_MAX_BYTES = "4";
    await assert.rejects(registerImageAsset({ filename: "generated.png", assetRoot: f.root, registryDir: f.registryDir }), /asset size/);
    assert.equal(fs.readdirSync(f.registryDir).length, 0);
  } finally {
    if (prior === undefined) delete process.env.ASSET_MAX_BYTES; else process.env.ASSET_MAX_BYTES = prior;
    f.cleanup();
  }
});


test("audio and video assets use the same content-addressed integrity contract", async () => {
  const f = fixture();
  try {
    const wav = Buffer.from("RIFF0000WAVEfmt ");
    const mp4 = Buffer.concat([Buffer.alloc(4), Buffer.from("ftypisom0000")]);
    fs.writeFileSync(path.join(f.root, "voice.wav"), wav);
    fs.writeFileSync(path.join(f.root, "clip.mp4"), mp4);

    const audio = await registerAudioAsset({
      filename: "voice.wav", owner: "voice-agent", jobId: "voice-job",
      provenance: { provider: "piper", voice: "en_US" },
      assetRoot: f.root, registryDir: f.registryDir,
    });
    const video = await registerVideoAsset({
      filename: "clip.mp4", owner: "video-agent", jobId: "video-job",
      provenance: { provider: "upload", transcode: "none" },
      assetRoot: f.root, registryDir: f.registryDir,
    });

    assert.equal(audio.media_type, "audio/wav");
    assert.equal(video.media_type, "video/mp4");
    assert.equal(audio.sha256, crypto.createHash("sha256").update(wav).digest("hex"));
    assert.equal(video.sha256, crypto.createHash("sha256").update(mp4).digest("hex"));
    const verifiedAudio = await verifyAssetContent(audio.asset_id, { registryDir: f.registryDir, assetRoot: f.root });
    const verifiedVideo = await verifyAssetContent(video.asset_id, { registryDir: f.registryDir, assetRoot: f.root });
    assert.deepEqual(verifiedAudio.content, wav);
    assert.deepEqual(verifiedVideo.content, mp4);
  } finally { f.cleanup(); }
});

test("audio and video registration reject extension/signature mismatches and cross-kind files", async () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, "fake.wav"), "not a wave file");
    fs.writeFileSync(path.join(f.root, "still.png"), PNG_BYTES);
    await assert.rejects(
      registerAudioAsset({ filename: "fake.wav", assetRoot: f.root, registryDir: f.registryDir }),
      /do not match/,
    );
    await assert.rejects(
      registerAudioAsset({ filename: "still.png", assetRoot: f.root, registryDir: f.registryDir }),
      /must be of type audio/,
    );
    await assert.rejects(
      registerVideoAsset({ filename: "still.png", assetRoot: f.root, registryDir: f.registryDir }),
      /must be of type video/,
    );
    assert.equal(fs.readdirSync(f.registryDir).length, 0);
  } finally { f.cleanup(); }
});


test("video webm and audio mp3 signatures are recognized", async () => {
  const f = fixture();
  try {
    const mp3 = Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x00metadata");
    const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x93, 0x42, 0x82, 0x88]);
    fs.writeFileSync(path.join(f.root, "speech.mp3"), mp3);
    fs.writeFileSync(path.join(f.root, "screen.webm"), webm);
    const audio = await registerAudioAsset({
      filename: "speech.mp3", owner: "voice-agent", assetRoot: f.root, registryDir: f.registryDir,
    });
    const video = await registerVideoAsset({
      filename: "screen.webm", owner: "video-agent", assetRoot: f.root, registryDir: f.registryDir,
    });
    assert.equal(audio.media_type, "audio/mpeg");
    assert.equal(video.media_type, "video/webm");
    assert.ok(await verifyAssetContent(audio.asset_id, { registryDir: f.registryDir, assetRoot: f.root }));
    assert.ok(await verifyAssetContent(video.asset_id, { registryDir: f.registryDir, assetRoot: f.root }));
  } finally { f.cleanup(); }
});


test("asset metadata is checked against the shared asset-reference v1 contract", async () => {
  const f = fixture();
  try {
    const asset = await registerImageAsset({
      filename: "generated.png", owner: "contract-test",
      provenance: { provider: "unit-test", revision: 1 },
      assetRoot: f.root, registryDir: f.registryDir,
    });
    const recordPath = path.join(f.registryDir, `${asset.asset_id}.json`);
    const original = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    assert.equal(original.asset_version, "asset-reference/1");
    assert.match(original.sha256, /^[a-f0-9]{64}$/);
    assert.equal(original.storage_uri, `/api/assets/${asset.asset_id}/content`);
    assert.equal(typeof original.created_at, "string");
    assert.equal(original.sensitivity, "private");
    assert.deepEqual(readAssetReference(asset.asset_id, { registryDir: f.registryDir }), asset);

    const offsetTimestamp = { ...original, created_at: "2026-12-25T05:00:00.125+05:30" };
    fs.writeFileSync(recordPath, JSON.stringify(offsetTimestamp), { mode: 0o600 });
    assert.ok(readAssetReference(asset.asset_id, { registryDir: f.registryDir }));

    for (const [key, value] of [
      ["sha256", "not-a-digest"],
      ["media_type", "application/octet-stream"],
      ["sensitivity", "unknown"],
      ["created_at", "December 25, 2026"],
      ["created_at", "2026-12-25 05:00:00Z"],
      ["created_at", "2026-02-30T05:00:00Z"],
      ["created_at", "2026-12-25T05:00:00+0000"],
      ["unexpected", "field"],
    ]) {
      fs.writeFileSync(recordPath, JSON.stringify({ ...original, [key]: value }), { mode: 0o600 });
      assert.equal(readAssetReference(asset.asset_id, { registryDir: f.registryDir }), null, key);
      assert.equal(await verifyAssetContent(asset.asset_id, { registryDir: f.registryDir, assetRoot: f.root }), null, key);
    }
  } finally { f.cleanup(); }
});


test("asset registry rejects a tampered record that claims an oversized file", async () => {
  const f = fixture();
  try {
    const asset = await registerImageAsset({
      filename: "generated.png", owner: "size-test",
      assetRoot: f.root, registryDir: f.registryDir,
    });
    const recordPath = path.join(f.registryDir, `${asset.asset_id}.json`);
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    record.size_bytes = 128 * 1024 * 1024 + 1;
    fs.writeFileSync(recordPath, JSON.stringify(record), { mode: 0o600 });
    assert.equal(readAssetReference(asset.asset_id, { registryDir: f.registryDir }), null);
    assert.equal(await verifyAssetContent(asset.asset_id, { registryDir: f.registryDir, assetRoot: f.root }), null);
  } finally { f.cleanup(); }
});


test("asset references accept schema-optional provenance metadata", async () => {
  const f = fixture();
  try {
    const asset = await registerImageAsset({
      filename: "generated.png", owner: "optional-provenance",
      assetRoot: f.root, registryDir: f.registryDir,
    });
    const recordPath = path.join(f.registryDir, `${asset.asset_id}.json`);
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    delete record.provenance;
    fs.writeFileSync(recordPath, JSON.stringify(record), { mode: 0o600 });
    assert.equal(readAssetReference(asset.asset_id, { registryDir: f.registryDir }).asset_id, asset.asset_id);
    const verified = await verifyAssetContent(asset.asset_id, { registryDir: f.registryDir, assetRoot: f.root });
    assert.equal(verified.reference.asset_id, asset.asset_id);
  } finally { f.cleanup(); }
});


test("Crow OS shared asset-reference conformance vectors are accepted consistently", () => {
  const f = fixture();
  try {
    const vectorsPath = path.resolve("schemas/conformance/asset-reference-v1.json");
    const vectors = JSON.parse(fs.readFileSync(vectorsPath, "utf8"));
    assert.equal(vectors.contract, "asset-reference/1");
    const schemaPath = path.resolve("schemas/asset-reference-v1.schema.json");
    const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
    assert.equal(vectors.schema, "schemas/asset-reference-v1.schema.json");
    assert.equal(schema.$id, "https://crow-os.local/schemas/asset-reference-v1.schema.json");
    assert.equal(schema.properties.asset_version.const, vectors.contract);
    assert.equal(schema.additionalProperties, false);
    for (const vector of vectors.valid) {
      const record = { ...vector.value, storage_path: path.join(f.root, "generated.png") };
      fs.writeFileSync(path.join(f.registryDir, `${record.asset_id}.json`), JSON.stringify(record), { mode: 0o600 });
      const parsed = readAssetReference(record.asset_id, { registryDir: f.registryDir });
      assert.equal(parsed.asset_id, record.asset_id, vector.id);
    }
    for (const vector of vectors.invalid) {
      const record = { ...vector.value, storage_path: path.join(f.root, "generated.png") };
      fs.writeFileSync(path.join(f.registryDir, `${record.asset_id}.json`), JSON.stringify(record), { mode: 0o600 });
      assert.equal(readAssetReference(record.asset_id, { registryDir: f.registryDir }), null, vector.id);
    }
  } finally { f.cleanup(); }
});
