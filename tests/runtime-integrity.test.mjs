import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { verifyNativeRegistry } from "../src/engine-manager.ts";

const digest = value => createHash("sha256").update(value).digest("hex");
function fixture(t, schema) {
  const base = mkdtempSync(path.join(tmpdir(), "tau-ocr-registry3-")); t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "runtime"); const workerPath = path.join(base, "worker.exe");
  const payload = { ".venv/Scripts/python.exe": "fake-python-bytes", ".venv/Lib/site-packages/pkg/data.bin": "full-payload-entry", "models/tiny.bin": "model", "vendor/runtime.bin": "vendor", "local-service/server.py": "# server" };
  const files = []; for (const [relative, content] of Object.entries(payload)) { const full = path.join(root, ...relative.split("/")); mkdirSync(path.dirname(full), { recursive: true }); writeFileSync(full, content); files.push({ path: relative, bytes: Buffer.byteLength(content), sha256: digest(content) }); }
  const manifest = { schema: schema ?? 3, version: "0.3.0-schema3-test", files, generatedBy: "test", signature: null };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n"); writeFileSync(path.join(root, "runtime-integrity.json"), manifestBytes);
  writeFileSync(workerPath, "fake-native-supervisor");
  const raw = { schema: schema ?? 3, version: manifest.version, root, worker: { path: workerPath, bytes: Buffer.byteLength("fake-native-supervisor"), sha256: digest("fake-native-supervisor") }, materialization: "copy" };
  if (raw.schema === 3) raw.manifestSha256 = digest(manifestBytes); else raw.files = files;
  return { base, root, workerPath, manifest, manifestBytes, raw, payload };
}

test("schema3 compact registry binds full manifest bytes and returns the verified root", async t => {
  const f = fixture(t); assert.equal("files" in f.raw, false); assert.equal(f.manifest.files.length, 5);
  assert.equal(await verifyNativeRegistry(f.raw, f.workerPath), path.resolve(f.root));
});

test("schema3 rejects a manifest changed after registration", async t => {
  const f = fixture(t); writeFileSync(path.join(f.root, "runtime-integrity.json"), Buffer.concat([f.manifestBytes, Buffer.from(" ")]));
  await assert.rejects(() => verifyNativeRegistry(f.raw, f.workerPath), /完整性清单摘要与安装登记不一致/);
});

test("schema3 rejects a supervisor hash mismatch and duplicate inventory paths", async t => {
  const f = fixture(t); writeFileSync(f.workerPath, "tampered-supervisor");
  await assert.rejects(() => verifyNativeRegistry(f.raw, f.workerPath), /运行文件大小不匹配|运行文件 SHA-256 不匹配/);
  const g = fixture(t); const duplicate = structuredClone(g.manifest); duplicate.files.push(duplicate.files[0]);
  const bytes = Buffer.from(JSON.stringify(duplicate, null, 2) + "\n"); writeFileSync(path.join(g.root, "runtime-integrity.json"), bytes); g.raw.manifestSha256 = digest(bytes);
  await assert.rejects(() => verifyNativeRegistry(g.raw, g.workerPath), /运行时完整性清单包含重复路径/);
});

test("legacy schema2 registration remains readable with explicit file inventory", async t => {
  const f = fixture(t, 2); assert.equal(await verifyNativeRegistry(f.raw, f.workerPath), path.resolve(f.root));
});
