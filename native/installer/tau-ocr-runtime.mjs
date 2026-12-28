#!/usr/bin/env node
// Versioned engine-component installer for the native supervisor. No network access and no plugin publishing.
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import { createReadStream } from "node:fs";
import { copyFile, link, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { availableParallelism } from "node:os";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SOURCE = path.resolve(SCRIPT_DIR, "..", "..");
const WORKER_BIN_DIR = "C:\\ProgramData\\TauPaddleOCRVL\\bin";
const WORKER_NAME = "tau-ocr-vl-worker.exe";
// Bounded file-level parallelism for payload copies and full SHA-256 verification. One sequential stream per small file was measured at ~6 minutes from cold start.
const IO_CONCURRENCY = Math.max(4, Math.min(16, availableParallelism()));
const RUNTIME_DIRS = [".venv", "models", "vendor"];
const RUNTIME_FILES = [
  "local-service/server.py",
  "local-service/requirements.lock.txt",
  "models/paddlex/official_models/PP-DocLayoutV4/inference.yml",
  ".venv/Scripts/python.exe",
  ".venv/pyvenv.cfg",
  "models/PaddleOCR-VL-1.8-GGUF.gguf",
  "models/PaddleOCR-VL-1.8-GGUF-mmproj.gguf",
  "models/paddlex/official_models/PP-DocLayoutV4_onnx/inference.onnx",
  "models/paddlex/official_models/PP-DocLayoutV4_onnx/inference.yml",
];
const readJson = async file => JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
const sha256 = async file => new Promise((resolve, reject) => {
  const hash = createHash("sha256");
  const input = createReadStream(file);
  input.on("error", reject);
  input.on("data", chunk => hash.update(chunk));
  input.on("end", () => resolve(hash.digest("hex")));
});
const writeAtomic = async (file, text) => {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = file + "." + randomUUID() + ".tmp";
  await writeFile(temporary, text, "utf8");
  await rename(temporary, file);
};
const parseArgs = argv => {
  const [command = "status", ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (!flag.startsWith("--")) throw new Error("无法识别的参数：" + flag);
    const key = flag.slice(2);
    if (key === "force" || key === "hardlink") { options[key] = true; continue; }
    const value = rest[++index];
    if (value === undefined || value.startsWith("--")) throw new Error("参数缺少值：" + flag);
    options[key] = value;
  }
  return { command, options };
};
function pathsFor(env = process.env, workerBinDir = WORKER_BIN_DIR) {
  const base = path.join(env.LOCALAPPDATA || path.join(env.USERPROFILE || "", "AppData", "Local"), "TauPaddleOCRVL");
  return { base, registry: path.join(base, "runtime.json"), state: path.join(base, "native-state.json"), versions: path.join(base, "versions"), workerBinDir: path.resolve(workerBinDir) };
}
async function forEachConcurrent(items, limit, task) {
  let next = 0;
  let failure;
  async function worker() {
    while (!failure) {
      const index = next++;
      if (index >= items.length) return;
      try { await task(items[index], index); } catch (error) { failure = error; return; }
    }
  }
  // Stop scheduling after first error, wait for operations already in flight, then reject. This prevents cleanup racing live writes.
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  if (failure) throw failure;
}
const validVersion = value => typeof value === "string" && /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/.test(value) && !value.includes("..");
// Copies are the production default; hardlinks are an explicit development-only space optimization.
// Walk first, then perform file copies through one global bounded worker pool so nested directories cannot multiply concurrency.
async function materializeTree(source, destination, counters, hardlink, skip = () => false) {
  const queued = [];
  async function collect(fromDirectory, toDirectory) {
    await mkdir(toDirectory, { recursive: true });
    for (const entry of await readdir(fromDirectory, { withFileTypes: true })) {
      const from = path.join(fromDirectory, entry.name);
      const to = path.join(toDirectory, entry.name);
      if (skip(entry)) continue;
      if (entry.isSymbolicLink()) throw new Error("运行时不支持符号链接：" + from);
      if (entry.isDirectory()) { await collect(from, to); continue; }
      if (!entry.isFile()) throw new Error("运行时不支持特殊文件：" + from);
      queued.push({ from, to });
    }
  }
  await collect(source, destination);
  await forEachConcurrent(queued, IO_CONCURRENCY, async ({ from, to }) => {
    if (!hardlink) { await copyFile(from, to, fsConstants.COPYFILE_EXCL); counters.copies += 1; return; }
    try { await link(from, to); counters.hardlinks += 1; }
    catch (error) { if (error?.code !== "EXDEV" && error?.code !== "EPERM") throw error; await copyFile(from, to, fsConstants.COPYFILE_EXCL); counters.copies += 1; }
  });
}
const FULL_RUNTIME_ROOTS = [...RUNTIME_DIRS, "local-service"];
const DIGEST = /^[a-f0-9]{64}$/;
function validEntryFile(item) {
  return typeof item?.path === "string" && /^(?:\.venv|models|vendor|local-service)\/[^\r\n\0\\]+$/.test(item.path) && !item.path.split("/").includes("..")
    && typeof item.bytes === "number" && Number.isSafeInteger(item.bytes) && item.bytes >= 0
    && typeof item.sha256 === "string" && DIGEST.test(item.sha256);
}
// Schema 3 inventories every regular file in the materialized payload (.venv, models, vendor, local-service), sorted by ordinal path.
// Bytecode caches are excluded because materialization omits __pycache__ and the supervisor launches Python with -B.
async function describeFiles(root) {
  const relatives = [];
  async function collect(directory, prefix) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = prefix + "/" + entry.name;
      if (entry.isSymbolicLink()) throw new Error("运行时不支持符号链接：" + relative);
      if (entry.isDirectory()) {
        if (entry.name === "__pycache__") continue;
        await collect(path.join(directory, entry.name), relative);
      } else if (entry.isFile()) relatives.push(relative);
      else throw new Error("运行时不支持特殊文件：" + relative);
    }
  }
  for (const top of FULL_RUNTIME_ROOTS) await collect(path.join(root, top), top);
  relatives.sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const files = new Array(relatives.length);
  await forEachConcurrent(relatives, IO_CONCURRENCY, async (relative, index) => {
    const full = path.join(root, relative.replaceAll("/", path.sep));
    const info = await lstat(full);
    if (!info.isFile()) throw new Error("运行时缺少文件：" + relative);
    files[index] = { path: relative, bytes: info.size, sha256: await sha256(full) };
  });
  return files;
}
// Schema3 closes the addition gap: every regular file under payload roots must be listed, including bytecode caches. Python -B prevents writing caches but can still read a planted .pyc; only runtime logs outside payload roots are allowed.
async function assertNoUnlistedPayload(root, listed) {
  async function scan(directory, prefix) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = prefix + "/" + entry.name;
      if (entry.isSymbolicLink()) throw new Error("完整性校验失败：未登记的符号链接 " + path.join(directory, entry.name));
      if (entry.isDirectory()) { await scan(path.join(directory, entry.name), relative); continue; }
      if (!entry.isFile()) throw new Error("完整性校验失败：未登记的特殊文件 " + path.join(directory, entry.name));
      if (!listed.has(relative.toLowerCase())) throw new Error("完整性校验失败：未登记的运行时文件 " + path.join(directory, entry.name));
    }
  }
  for (const top of FULL_RUNTIME_ROOTS) await scan(path.join(root, top), top);
}
async function verifyEntry(entry, workerPath = entry?.worker?.path, { rehashPayload = true } = {}) {
  if (!validVersion(entry?.version) || typeof entry?.root !== "string" || !path.isAbsolute(entry.root)) throw new Error("安装记录无效");
  if (!entry.worker?.path || !path.isAbsolute(entry.worker.path) || typeof entry.worker.bytes !== "number" || typeof entry.worker.sha256 !== "string") throw new Error("安装记录缺少原生 supervisor 完整性信息");
  const schema = entry.schema ?? 2;
  let manifestBytes;
  try { manifestBytes = await readFile(path.join(entry.root, "runtime-integrity.json")); } catch { throw new Error("运行时缺少完整性清单"); }
  let manifest;
  try { manifest = JSON.parse(manifestBytes.toString("utf8").replace(/^\uFEFF/, "")); } catch { throw new Error("运行时完整性清单不是有效 JSON"); }
  let files;
  if (schema === 3) {
    if (typeof entry.manifestSha256 !== "string" || !DIGEST.test(entry.manifestSha256)) throw new Error("安装记录缺少完整清单摘要");
    if (createHash("sha256").update(manifestBytes).digest("hex") !== entry.manifestSha256) throw new Error("运行时完整性清单摘要不匹配");
    if (manifest.schema !== 3 || manifest.version !== entry.version || !Array.isArray(manifest.files) || manifest.files.length === 0) throw new Error("运行时完整性清单与安装记录不一致");
    files = manifest.files;
  } else if (schema === 2) {
    if (!Array.isArray(entry.files) || entry.files.length === 0) throw new Error("安装记录缺少完整性信息");
    if (manifest.schema !== 2 || manifest.version !== entry.version || JSON.stringify(manifest.files) !== JSON.stringify(entry.files)) throw new Error("运行时完整性清单与安装记录不一致");
    files = entry.files;
  } else throw new Error("安装记录完整性 schema 无效");
  const seen = new Set();
  for (const item of files) {
    if (!validEntryFile(item) || seen.has(item.path.toLowerCase())) throw new Error("运行时完整性清单包含无效或重复路径");
    seen.add(item.path.toLowerCase());
  }
  // install just computed all hashes from the copied staging files; status/rollback always rehash the complete payload.
  if (rehashPayload) await forEachConcurrent(files, IO_CONCURRENCY, async item => {
    const full = path.join(entry.root, item.path.replaceAll("/", path.sep));
    const info = await lstat(full).catch(() => null);
    if (!info?.isFile()) throw new Error("完整性校验失败：缺少或非普通文件 " + full);
    if (info.size !== item.bytes || await sha256(full) !== item.sha256) throw new Error("完整性校验失败：" + full);
  });
  if (schema === 3) await assertNoUnlistedPayload(entry.root, seen);
  const workerInfo = await lstat(workerPath).catch(() => null);
  if (!workerInfo?.isFile() || workerInfo.size !== entry.worker.bytes || await sha256(workerPath) !== entry.worker.sha256) throw new Error("完整性校验失败：" + workerPath);
}
async function buildVersion(source, version, paths, workerSource, hardlink = false) {
  if (!validVersion(version)) throw new Error("版本号只能包含字母、数字、点、横线、下划线。");
  for (const required of [".venv/Scripts/python.exe", "local-service/server.py", "models/PaddleOCR-VL-1.8-GGUF.gguf", "models/PaddleOCR-VL-1.8-GGUF-mmproj.gguf", "vendor/llama-b13712-vulkan/llama-server.exe"]) {
    if (!existsSync(path.join(source, required))) throw new Error("准备好的运行时缺少：" + required);
  }
  const workerInfo = await lstat(workerSource).catch(() => null);
  if (!workerInfo?.isFile()) throw new Error("找不到已发布的原生 supervisor：" + workerSource);
  await mkdir(paths.versions, { recursive: true });
  const staging = path.join(paths.versions, ".staging-" + randomUUID());
  const counters = { hardlinks: 0, copies: 0 };
  try {
    await mkdir(staging, { recursive: true });
    for (const directory of RUNTIME_DIRS) await materializeTree(path.join(source, directory), path.join(staging, directory), counters, hardlink, entry => entry.isDirectory() && entry.name === "__pycache__");
    await materializeTree(path.join(source, "local-service"), path.join(staging, "local-service"), counters, hardlink, entry => entry.isDirectory() && entry.name === "__pycache__");
    await mkdir(path.join(staging, "logs"), { recursive: true });
    const files = await describeFiles(staging);
    const manifest = { schema: 3, version, files, generatedBy: "tau-ocr-runtime-installer", signature: null };
    const manifestText = JSON.stringify(manifest, null, 2) + "\n";
    const manifestSha256 = createHash("sha256").update(manifestText, "utf8").digest("hex");
    await writeFile(path.join(staging, "runtime-integrity.json"), manifestText, "utf8");
    const workerVersionDir = path.join(paths.workerBinDir, "versions", version);
    await mkdir(workerVersionDir, { recursive: true });
    const versionedWorker = path.join(workerVersionDir, WORKER_NAME);
    await copyFile(workerSource, versionedWorker);
    const worker = { path: path.join(paths.workerBinDir, WORKER_NAME), bytes: workerInfo.size, sha256: await sha256(versionedWorker) };
    const destination = path.join(paths.versions, version);
    if (existsSync(destination)) {
      const moved = path.join(paths.versions, ".replaced-" + randomUUID());
      await rename(destination, moved);
      try { await rename(staging, destination); await rm(moved, { recursive: true, force: true }); }
      catch (error) { await rename(moved, destination).catch(() => undefined); throw error; }
    } else await rename(staging, destination);
    const activeTemporary = worker.path + "." + randomUUID() + ".tmp";
    await copyFile(versionedWorker, activeTemporary);
    await rename(activeTemporary, worker.path);
    return { schema: 3, version, root: destination, manifestSha256, worker, materialization: hardlink ? "hardlink" : "copy", installedAt: new Date().toISOString(), layout: "native supervisor + packaged official Paddle layout runtime" };
  } catch (error) { await rm(staging, { recursive: true, force: true }); throw error; }
}
async function register(entry, paths, state) {
  const schema = entry.schema ?? 2;
  const payload = schema === 3
    ? { schema: 3, version: entry.version, root: entry.root, manifestSha256: entry.manifestSha256, worker: entry.worker, materialization: entry.materialization || "unknown", registeredAt: new Date().toISOString() }
    : { schema: 2, version: entry.version, root: entry.root, files: entry.files, worker: entry.worker, materialization: entry.materialization || "unknown", registeredAt: new Date().toISOString() };
  await writeAtomic(paths.registry, JSON.stringify(payload, null, 2) + "\n");
  await writeAtomic(paths.state, JSON.stringify(state, null, 2) + "\n");
}
async function install(options, paths, { repair = false } = {}) {
  const source = path.resolve(options.source || DEFAULT_SOURCE);
  const state = existsSync(paths.state) ? await readJson(paths.state) : { schema: 1, current: null, previous: null, installed: {} };
  if (state.schema !== 1) throw new Error("安装状态无法识别");
  const version = options.version || state.current || "0.3.0-native.1";
  if (state.installed[version] && !repair && !options.force) throw new Error("版本已安装：" + version + "；修复请用 repair，安装新版本请指定新的 --version。");
  const workerSource = path.resolve(options["worker-source"] || path.join(source, "native", "TauOcrWorker", "publish", WORKER_NAME));
  const entry = await buildVersion(source, version, paths, workerSource, Boolean(options.hardlink));
  // Payload bytes were just read and hashed from this copy by describeFiles; avoid a second full sequential pass during install.
  // The compact manifest digest and the copied worker hash are still verified here. `status` and `repair` rehash every payload file.
  await verifyEntry(entry, undefined, { rehashPayload: false });
  const oldVersion = state.current && state.current !== version ? state.current : null;
  state.installed[version] = entry;
  if (repair && state.current === version) state.previous = state.previous && state.previous !== version ? state.previous : null;
  else state.previous = oldVersion || state.previous;
  state.current = version;
  await register(entry, paths, state);
  return entry;
}
async function rollback(paths) {
  const state = await readJson(paths.state);
  if (!state.previous || !state.installed[state.previous]) throw new Error("没有可回滚的上一版本。");
  const target = state.installed[state.previous];
  const source = path.join(paths.workerBinDir, "versions", state.previous, WORKER_NAME);
  await verifyEntry(target, source);
  await copyFile(source, target.worker.path + ".rollback.tmp");
  await rename(target.worker.path + ".rollback.tmp", target.worker.path);
  await verifyEntry(target);
  const older = state.current; state.current = state.previous; state.previous = older;
  await register(target, paths, state);
  return target;
}
async function uninstall(paths) {
  for (const directory of [paths.versions, path.join(paths.workerBinDir, "versions")]) await rm(directory, { recursive: true, force: true });
  for (const file of [paths.registry, paths.state, path.join(paths.workerBinDir, WORKER_NAME)]) await rm(file, { force: true });
}
async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  // --test-worker-bin-dir keeps automated installer tests out of shared ProgramData. Production omits it and stays pinned to WORKER_BIN_DIR.
  const paths = pathsFor(process.env, options["test-worker-bin-dir"] || WORKER_BIN_DIR);
  if (command === "install" || command === "repair") {
    const entry = await install(options, paths, { repair: command === "repair" });
    process.stdout.write(JSON.stringify({ ok: true, action: command, version: entry.version, root: entry.root, supervisorSha256: entry.worker.sha256, signed: false }) + "\n");
    return;
  }
  if (command === "rollback") {
    const entry = await rollback(paths);
    process.stdout.write(JSON.stringify({ ok: true, action: command, activeVersion: entry.version, root: entry.root, signed: false }) + "\n");
    return;
  }
  if (command === "status") {
    const registry = existsSync(paths.registry) ? await readJson(paths.registry) : null;
    const state = existsSync(paths.state) ? await readJson(paths.state) : null;
    let valid = false;
    if (registry) try { await verifyEntry(registry); valid = true; } catch (error) { valid = String(error.message); }
    process.stdout.write(JSON.stringify({ ok: valid === true, registry, current: state?.current ?? null, previous: state?.previous ?? null, installed: Object.keys(state?.installed ?? {}), integrity: valid, signed: false }) + "\n");
    if (valid !== true) process.exitCode = 1;
    return;
  }
  if (command === "uninstall") {
    await uninstall(paths);
    process.stdout.write(JSON.stringify({ ok: true, action: command, note: "Removed program links, native supervisor copies and runtime registration; prepared source runtime and models were not deleted." }) + "\n");
    return;
  }
  throw new Error("未知命令：" + command + "。可用 install、repair、rollback、status、uninstall。");
}
main().catch(error => { process.stderr.write("tau-ocr-runtime installer: " + (error?.message || String(error)) + "\n"); process.exitCode = 1; });
