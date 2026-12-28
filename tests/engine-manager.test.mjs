import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_ENGINE_START_TIMEOUT_MS, EngineManager, resolveRuntimeRoot, runtimeRegistryPath } from "../src/engine-manager.ts";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const capture = promise => promise.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
const PORT = 45876;

function fixture(t) {
  const base = mkdtempSync(path.join(tmpdir(), "tau-ocr-engine-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const local = path.join(base, "LocalAppData");
  const root = path.join(base, "runtime with spaces");
  mkdirSync(path.join(root, ".venv", "Scripts"), { recursive: true });
  mkdirSync(path.join(root, "local-service"), { recursive: true });
  writeFileSync(path.join(root, ".venv", "Scripts", "python.exe"), "fake");
  writeFileSync(path.join(root, "local-service", "server.py"), "# fake");
  const env = { LOCALAPPDATA: local, TAU_PADDLEOCR_VL_ALLOW_DEV_RUNTIME: "1" };
  return { base, local, root, env };
}

function register(f, root = f.root) {
  const file = runtimeRegistryPath(f.env);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ schema: 1, root }));
}

function harness({ readyDelayMs = 5, port = PORT, available = false } = {}) {
  const state = { available, runCount: 0, runs: [], versions: [], readyDelayMs };
  const fetchImpl = async url => {
    if (!state.available) throw new TypeError("fetch failed");
    if (!String(url).endsWith("/health")) throw new Error("unexpected URL");
    return Response.json({ ok: true, ready: true, service: "tau-paddleocr-vl-local", version: "0.2.0", engine: "PaddleOCR-VL-1.8 · Vulkan", gpu: "Vulkan0 · AMD Radeon 780M Graphics" });
  };
  const runTool = (launch, options) => {
    state.runCount += 1;
    return new Promise((resolve, reject) => {
      const run = { launch, options, resolve, reject };
      state.runs.push(run);
      let timer;
      const cancelled = () => { clearTimeout(timer); state.available = false; reject(new Error("外部工具已取消")); };
      options.signal.addEventListener("abort", cancelled, { once: true });
      if (options.signal.aborted) { cancelled(); return; }
      timer = setTimeout(() => { if (state.autoReady !== false) state.available = true; }, state.readyDelayMs);
    });
  };
  state.crash = ({ exitCode = 1, stderr = "RuntimeError: Vulkan device lost", stdout = "" } = {}) => {
    state.available = false;
    state.runs.at(-1).resolve({ exitCode, stderr, stdout });
  };
  state.externalHealth = version => { state.available = true; state.versions.push(version); };
  return { state, fetchImpl, runTool, manager: (f, managerOptions = {}) => new EngineManager({ env: f.env, fetchImpl, runTool, findFreePort: async () => port, healthPollMs: 4, idleGraceMs: 24, startTimeoutMs: 1000, ...managerOptions }) };
}

test("runtime registration resolves only complete installed engines and produces validated launch arguments", async t => {
  const f = fixture(t);
  assert.equal(runtimeRegistryPath(f.env).toLowerCase(), path.join(f.local, "TauPaddleOCRVL", "runtime.json").toLowerCase());
  await assert.rejects(() => resolveRuntimeRoot(f.env), /尚未找到通过完整性校验的本机 PaddleOCR-VL 原生运行时.*tau-ocr-runtime install/);
  register(f);
  assert.equal(await resolveRuntimeRoot(f.env), f.root);
  assert.equal(await resolveRuntimeRoot({ ...f.env, TAU_PADDLEOCR_VL_RUNTIME: f.root }), f.root);
  const bad = fixture(t); mkdirSync(path.dirname(runtimeRegistryPath(bad.env)), { recursive: true }); writeFileSync(runtimeRegistryPath(bad.env), "{bad");
  await assert.rejects(() => resolveRuntimeRoot(bad.env), /登记文件无法读取或格式无效/);
  const h = harness(); register(f);
  const installed = h.manager(f);
  const lease = await installed.acquire();
  assert.equal(typeof lease.leaseId, "string");
  const launch = h.state.runs[0].launch;
  assert.equal(launch.root, f.root); assert.equal(launch.python, path.join(f.root, ".venv", "Scripts", "python.exe")); assert.equal(launch.server, path.join(f.root, "local-service", "server.py")); assert.equal(launch.port, PORT);
  assert.match(lease.authToken, /^[a-f0-9]{64}$/); assert.equal(launch.authToken, lease.authToken);
  assert.equal(h.state.runs[0].options.env.TAU_OCR_AUTH_TOKEN, lease.authToken); assert.equal(h.state.runs[0].options.env.TAU_PADDLEOCR_PORT, String(PORT)); assert.equal(h.state.runs[0].options.env.TAU_PADDLEOCR_RUNTIME_ROOT, f.root);
  assert.equal(JSON.stringify(installed.status()).includes(lease.authToken), false);
  await installed.dispose();
});

test("first recognition starts one managed engine, reuses it across leases, and idle-releases it", async t => {
  const f = fixture(t); register(f); const h = harness({ readyDelayMs: 24 }); const manager = h.manager(f);
  const [a, b] = await Promise.all([manager.acquire(), manager.acquire()]);
  assert.equal(h.state.runCount, 1); assert.notEqual(a.leaseId, b.leaseId);
  assert.equal(a.phase, "ready"); assert.equal(a.managed, true); assert.equal(a.endpoint, `http://127.0.0.1:${PORT}`);
  assert.equal(a.version, "0.2.0"); assert.equal(a.gpu, "Vulkan0 · AMD Radeon 780M Graphics");
  assert.equal(h.state.runs[0].options.timeoutMs, 0); assert.match(h.state.runs[0].options.env.TAU_OCR_AUTH_TOKEN, /^[a-f0-9]{64}$/); assert.equal(h.state.runs[0].options.signal.aborted, false);
  assert.equal(a.authToken, b.authToken); assert.equal(JSON.stringify(manager.status()).includes(a.authToken), false); const polled = manager.acquireReady(); assert.equal(polled.authToken, a.authToken); await manager.release(polled.leaseId);
  assert.equal(manager.status().phase, "ready");
  await manager.release(a.leaseId); assert.equal(manager.status().phase, "ready");
  await manager.dispose();
});

test("last lease release keeps the engine warm briefly, then stops the host-managed tool", async t => {
  const f = fixture(t); register(f); const h = harness(); const manager = h.manager(f);
  const lease = await manager.acquire(); await manager.release(lease.leaseId);
  assert.equal(manager.status().phase, "ready"); assert.equal(h.state.runs[0].options.signal.aborted, false);
  await sleep(60);
  assert.equal(manager.status().phase, "stopped"); assert.equal(h.state.runs[0].options.signal.aborted, true); assert.equal(h.state.available, false);
  const again = await manager.acquire(); assert.equal(h.state.runCount, 2); assert.equal(again.phase, "ready"); assert.notEqual(again.authToken, lease.authToken);
  await manager.dispose(); assert.equal(h.state.runs[1].options.signal.aborted, true);
});

test("crashes are reported with exit detail and the next recognition starts a fresh engine", async t => {
  const f = fixture(t); register(f); const h = harness(); const manager = h.manager(f);
  const first = await manager.acquire();
  h.state.crash({ exitCode: 1, stderr: "trace...\nRuntimeError: Vulkan device lost\n" });
  await sleep(8);
  const failed = manager.status(); assert.equal(failed.phase, "failed"); assert.match(failed.message, /意外退出（退出码 1）/); assert.match(failed.message, /Vulkan device lost/);
  assert.equal(failed.endpoint, undefined);
  const second = await manager.acquire(); assert.equal(second.phase, "ready"); assert.notEqual(second.leaseId, first.leaseId); assert.equal(h.state.runCount, 2);
  await manager.dispose();
});

test("startup timeout and missing runtime fail actionably without leaving a process behind", async t => {
  const f = fixture(t); register(f); const h = harness({ readyDelayMs: 100 }); h.state.autoReady = false;
  const timed = h.manager(f, { startTimeoutMs: 35 });
  const failure = await capture(timed.acquire());
  assert.equal(failure.ok, false); assert.match(failure.error.message, /启动失败.*没有就绪/);
  assert.equal(h.state.runs[0].options.signal.aborted, true); assert.equal(timed.status().phase, "failed");
  h.state.autoReady = true; h.state.readyDelayMs = 4;
  const retried = await timed.acquire(); assert.equal(retried.phase, "ready"); assert.equal(h.state.runCount, 2); await timed.dispose();
  const missing = harness(); const noRuntime = missing.manager(f); rmSync(path.dirname(runtimeRegistryPath(f.env)), { recursive: true, force: true });
  const unavailable = await capture(noRuntime.acquire());
  assert.equal(unavailable.ok, false); assert.match(unavailable.error.message, /尚未找到通过完整性校验的本机 PaddleOCR-VL 原生运行时/); assert.equal(missing.state.runCount, 0); assert.equal(noRuntime.status().phase, "failed");
});

test("default managed startup budget reserves 180 seconds for cold copied runtimes", () => {
  // The official Tau ONNX-mode E2E failed its first cold start past 90 seconds;
  // a warm retry was ready in 41.7 seconds. Keep explicit short overrides in
  // the tests above, while production defaults leave room for slow first loads.
  assert.equal(DEFAULT_ENGINE_START_TIMEOUT_MS, 180_000);
});

test("unauthenticated legacy service is ignored unless explicitly enabled for development", async t => {
  const f = fixture(t); const h = harness({ available: true }); const manager = h.manager(f);
  const denied = await capture(manager.acquire()); assert.equal(denied.ok, false); assert.equal(h.state.runCount, 0); await manager.dispose();
  register(f); const legacy = h.manager(f, { env: { ...f.env, TAU_PADDLEOCR_VL_ALLOW_LEGACY: "1" } });
  const lease = await legacy.acquire();
  assert.equal(lease.phase, "ready"); assert.equal(lease.managed, false); assert.equal(lease.endpoint, "http://127.0.0.1:8765"); assert.equal(lease.authToken, undefined); assert.equal(h.state.runCount, 0);
  await legacy.release(lease.leaseId); await sleep(40);
  assert.equal(legacy.status().phase, "ready"); assert.equal(legacy.status().managed, false); await legacy.dispose(); assert.equal(h.state.available, true);
});

test("dropped lease release expires automatically and stop/dispose cancel startup", async t => {
  const f = fixture(t); register(f); const h = harness(); const manager = h.manager(f, { leaseTtlMs: 25, idleGraceMs: 20 });
  const lease = await manager.acquire(); assert.equal(manager.status().phase, "ready");
  await sleep(85);
  assert.equal(manager.status().phase, "stopped"); assert.equal(h.state.runs[0].options.signal.aborted, true);
  assert.equal((await manager.release(lease.leaseId)).phase, "stopped");
  h.state.autoReady = false; h.state.available = false;
  const slow = harness({ port: PORT + 1, readyDelayMs: 200 }); slow.state.autoReady = false;
  const cancelMe = slow.manager(f); const pending = capture(cancelMe.start()); await sleep(12);
  const stopped = await cancelMe.stop(); assert.equal(stopped.phase, "stopped");
  const outcome = await pending; assert.equal(outcome.ok, false); assert.match(outcome.error.message, /启动已取消/); assert.equal(slow.state.runs[0].options.signal.aborted, true);
  await manager.dispose(); await manager.dispose();
});

test("background warmup exposes starting without blocking and ready polls only lease a ready engine", async t => {
  const f = fixture(t); register(f); const h = harness({ readyDelayMs: 80 }); const manager = h.manager(f);
  const started = manager.beginStart(); assert.equal(started.phase, "starting"); assert.equal(manager.beginStart().phase, "starting");
  const early = manager.acquireReady(); assert.equal(early.phase, "starting"); assert.equal("leaseId" in early, false);
  await sleep(24); assert.equal(manager.status().phase, "starting"); assert.equal(h.state.runCount, 1);
  await sleep(100);
  const lease = manager.acquireReady(); assert.equal(lease.phase, "ready"); assert.equal(typeof lease.leaseId, "string"); assert.equal(h.state.runCount, 1);
  await manager.release(lease.leaseId); await manager.dispose();
});

test("failed background warmup stays observable without acquireReady silently restarting it", async t => {
  const f = fixture(t); register(f); const h = harness({ readyDelayMs: 200 }); h.state.autoReady = false; const manager = h.manager(f, { startTimeoutMs: 35 });
  assert.equal(manager.beginStart().phase, "starting"); await sleep(80);
  const failed = manager.status(); assert.equal(failed.phase, "failed"); assert.match(failed.message, /启动失败.*没有就绪/);
  assert.equal(manager.acquireReady().phase, "failed"); assert.equal(manager.acquireReady().phase, "failed");
  assert.equal(h.state.runCount, 1); assert.equal(h.state.runs[0].options.signal.aborted, true);
  h.state.autoReady = true; h.state.readyDelayMs = 4;
  const retried = await manager.acquire(); assert.equal(retried.phase, "ready"); assert.equal(h.state.runCount, 2);
  await manager.release(retried.leaseId); await sleep(60); assert.equal(manager.status().phase, "stopped"); assert.equal(h.state.runs[1].options.signal.aborted, true);
  await manager.dispose();
});


test("warm engine survives OCR leases until explicit stop; subsequent on-demand start still idle-releases", async t => {
  const f = fixture(t); register(f); const h = harness({ readyDelayMs: 80 }); const manager = h.manager(f, { idleGraceMs: 25 });
  assert.equal(manager.beginStart().phase, "starting");
  await sleep(160); assert.equal(manager.status().phase, "ready"); assert.equal(h.state.runCount, 1); assert.equal(h.state.runs[0].options.signal.aborted, false);
  // Tau app-ready auto warmup has the same session-lifetime intent as the settings button.
  await sleep(90); assert.equal(manager.status().phase, "ready"); assert.equal(h.state.runCount, 1);
  const lease = manager.acquireReady(); assert.equal(lease.phase, "ready"); assert.equal(typeof lease.leaseId, "string"); assert.equal(h.state.runCount, 1);
  await sleep(60); assert.equal(manager.status().phase, "ready");
  assert.equal((await manager.release(lease.leaseId)).phase, "ready"); await sleep(85);
  // Unlike an on-demand start, a warm engine is not reclaimed just because the OCR lease ended.
  assert.equal(manager.status().phase, "ready"); assert.equal(h.state.runCount, 1); assert.equal(h.state.runs[0].options.signal.aborted, false);
  const stopped = await manager.stop(); assert.equal(stopped.phase, "stopped"); assert.equal(h.state.runs[0].options.signal.aborted, true);
  const again = await manager.acquire(); assert.equal(again.phase, "ready"); assert.equal(h.state.runCount, 2);
  await manager.release(again.leaseId); await sleep(70);
  assert.equal(manager.status().phase, "stopped"); assert.equal(h.state.runs[1].options.signal.aborted, true);
  await manager.dispose();
});

test("a warm request during an on-demand startup keeps the engine ready after its OCR leases end", async t => {
  const f = fixture(t); register(f); const h = harness({ readyDelayMs: 60 }); const manager = h.manager(f, { idleGraceMs: 20 });
  const pending = manager.acquire(); assert.equal(manager.beginStart().phase, "starting");
  const first = await pending; assert.equal(first.phase, "ready"); assert.equal(h.state.runCount, 1);
  await manager.release(first.leaseId); await sleep(65);
  assert.equal(manager.status().phase, "ready"); assert.equal(h.state.runCount, 1); assert.equal(h.state.runs[0].options.signal.aborted, false);
  const second = await manager.acquire(); assert.equal(second.phase, "ready"); await manager.release(second.leaseId); await sleep(65);
  assert.equal(manager.status().phase, "ready"); assert.equal(h.state.runCount, 1);
  await manager.dispose(); assert.equal(h.state.runs[0].options.signal.aborted, true);
});
