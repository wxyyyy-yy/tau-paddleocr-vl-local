import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const installer = fileURLToPath(new URL("../native/installer/tau-ocr-runtime.mjs", import.meta.url));
const digest = value => createHash("sha256").update(value).digest("hex");

function fixture(t) {
  const base = mkdtempSync(path.join(tmpdir(), "tau-ocr-installer-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const source = path.join(base, "source"); const local = path.join(base, "local"); const workerBin = path.join(base, "worker-bin");
  const payload = {
    ".venv/Scripts/python.exe": "fake-python", ".venv/pyvenv.cfg": "home = fixture", ".venv/Lib/site-packages/pkg/data.bin": "deep-package-payload",
    "models/PaddleOCR-VL-1.8-GGUF.gguf": "fake-model", "models/PaddleOCR-VL-1.8-GGUF-mmproj.gguf": "fake-mmproj", "models/nested/extra.bin": "extra-model-file",
    "vendor/llama-b13712-vulkan/llama-server.exe": "fake-llama", "vendor/other/data.bin": "extra-vendor-file",
    "local-service/server.py": "# server", "local-service/helper.txt": "helper",
  };
  for (const [relative, content] of Object.entries(payload)) { const full = path.join(source, ...relative.split("/")); mkdirSync(path.dirname(full), { recursive: true }); writeFileSync(full, content); }
  const ignored = path.join(source, ".venv", "Lib", "site-packages", "pkg", "__pycache__", "ignored.pyc"); mkdirSync(path.dirname(ignored), { recursive: true }); writeFileSync(ignored, "must not be copied or hashed");
  const workerSource = path.join(base, "build-worker.exe"); writeFileSync(workerSource, "supervisor-A");
  const run = (args, options = {}) => { const result = spawnSync(process.execPath, [installer, ...args, "--test-worker-bin-dir", workerBin], { env: { LOCALAPPDATA: local }, encoding: "utf8", timeout: 30000, ...options }); return { ...result, json: result.stdout.trim() ? JSON.parse(result.stdout) : null }; };
  return { base, source, local, workerBin, payload, workerSource, ignored, run, registryPath: path.join(local, "TauPaddleOCRVL", "runtime.json") };
}

test("schema3 installer full lifecycle uses isolated worker root, detects tampering, repairs, rolls back and uninstalls", t => {
  const f = fixture(t);
  const options = ["--source", f.source, "--worker-source", f.workerSource];
  const installed = f.run(["install", "--version", "1.0.0-test", ...options]);
  assert.equal(installed.status, 0, installed.stderr); assert.equal(installed.json.ok, true);
  const registry = JSON.parse(readFileSync(f.registryPath, "utf8"));
  assert.equal(registry.schema, 3); assert.equal("files" in registry, false); assert.equal(registry.worker.path, path.join(f.workerBin, "tau-ocr-vl-worker.exe"));
  assert.equal(registry.materialization, "copy"); assert.equal(registry.manifestSha256, digest(readFileSync(path.join(registry.root, "runtime-integrity.json"))));
  const manifest = JSON.parse(readFileSync(path.join(registry.root, "runtime-integrity.json"), "utf8"));
  const names = manifest.files.map(item => item.path);
  assert.equal(names.length, Object.keys(f.payload).length); assert.deepEqual(names, [...names].sort()); assert.equal(names.some(name => name.includes("__pycache__")), false);
  assert.deepEqual(manifest.files.find(item => item.path === ".venv/Lib/site-packages/pkg/data.bin"), { path: ".venv/Lib/site-packages/pkg/data.bin", bytes: Buffer.byteLength(f.payload[".venv/Lib/site-packages/pkg/data.bin"]), sha256: digest(f.payload[".venv/Lib/site-packages/pkg/data.bin"]) });
  assert.equal(existsSync(path.join(f.local, "TauPaddleOCRVL", "versions", "1.0.0-test", "runtime-integrity.json")), true);
  assert.equal(readFileSync(path.join(f.workerBin, "tau-ocr-vl-worker.exe"), "utf8"), "supervisor-A");

  // Added payload files are rejected even though every listed file is intact, including a planted .pyc under __pycache__.
  const injected = path.join(registry.root, "models", "injected.bin"); writeFileSync(injected, "unlisted"); let addedStatus = f.run(["status"]); assert.equal(addedStatus.status, 1); assert.equal(addedStatus.json.ok, false); assert.match(addedStatus.json.integrity, /未登记的运行时文件/); rmSync(injected);
  const pycache = path.join(registry.root, ".venv", "Lib", "site-packages", "pkg", "__pycache__"); mkdirSync(pycache, { recursive: true }); const planted = path.join(pycache, "runtime.cpython-312.pyc"); writeFileSync(planted, "planted bytecode cache"); let cacheStatus = f.run(["status"]); assert.equal(cacheStatus.status, 1); assert.equal(cacheStatus.json.ok, false); assert.match(cacheStatus.json.integrity, /未登记的运行时文件/); rmSync(planted); rmSync(pycache, { recursive: true }); assert.equal(f.run(["status"]).json.ok, true);

  if (process.platform === "win32") {
    // A directory junction is a reparse point requiring no administrator privilege. It must be rejected and removed without touching its outside target.
    const outside = path.join(f.base, "outside-junction"); mkdirSync(outside); const outsideFile = path.join(outside, "outside.txt"); writeFileSync(outsideFile, "outside-must-remain");
    const junction = path.join(registry.root, "vendor", "junction-outside"); symlinkSync(outside, junction, "junction");
    const junctionStatus = f.run(["status"]); assert.equal(junctionStatus.status, 1); assert.equal(junctionStatus.json.ok, false); assert.match(junctionStatus.json.integrity, /未登记的符号链接/);
    rmdirSync(junction); assert.equal(existsSync(outsideFile), true); const afterJunction = f.run(["status"]); assert.equal(afterJunction.status, 0, afterJunction.stderr); assert.equal(afterJunction.json.ok, true);
  }

  const deep = path.join(registry.root, ".venv", "Lib", "site-packages", "pkg", "data.bin");
  writeFileSync(deep, "tampered"); let status = f.run(["status"]); assert.equal(status.status, 1); assert.equal(status.json.ok, false); assert.match(status.json.integrity, /完整性校验失败/); writeFileSync(deep, f.payload[".venv/Lib/site-packages/pkg/data.bin"]);
  const active = path.join(f.workerBin, "tau-ocr-vl-worker.exe"); writeFileSync(active, "tampered-supervisor"); status = f.run(["status"]); assert.equal(status.status, 1); assert.equal(status.json.ok, false); assert.match(status.json.integrity, /完整性校验失败/);
  status = f.run(["status"]); assert.equal(status.status, 1); // still tampered
  const repaired = f.run(["repair", "--version", "1.0.0-test", ...options]); assert.equal(repaired.status, 0, repaired.stderr); assert.equal(repaired.json.action, "repair");
  status = f.run(["status"]); assert.equal(status.status, 0); assert.equal(status.json.ok, true); assert.equal(status.json.current, "1.0.0-test"); assert.equal(readFileSync(active, "utf8"), "supervisor-A");

  writeFileSync(f.workerSource, "supervisor-B");
  const second = f.run(["install", "--version", "1.1.0-test", ...options]); assert.equal(second.status, 0, second.stderr); assert.equal(readFileSync(active, "utf8"), "supervisor-B"); assert.equal(f.run(["status"]).json.current, "1.1.0-test");
  // Corrupt only the current v2 payload; v1 must remain intact so rollback can prove and restore it.
  const deepV2 = path.join(second.json.root, ".venv", "Lib", "site-packages", "pkg", "data.bin"); writeFileSync(deepV2, "payload-v2");
  const rolled = f.run(["rollback"]); assert.equal(rolled.status, 0, rolled.stderr); assert.equal(rolled.json.activeVersion, "1.0.0-test"); assert.equal(readFileSync(active, "utf8"), "supervisor-A"); status = f.run(["status"]); assert.equal(status.status, 0); assert.equal(status.json.current, "1.0.0-test"); assert.equal(status.json.previous, "1.1.0-test");
  const removed = f.run(["uninstall"]); assert.equal(removed.status, 0, removed.stderr); assert.equal(existsSync(f.registryPath), false); assert.equal(existsSync(path.join(f.local, "TauPaddleOCRVL", "versions")), false); assert.equal(existsSync(path.join(f.workerBin, "tau-ocr-vl-worker.exe")), false); assert.equal(existsSync(path.join(f.workerBin, "versions")), false);
  assert.equal(existsSync(path.join(f.source, ".venv", "Scripts", "python.exe")), true); assert.equal(existsSync(f.ignored), true);
});
