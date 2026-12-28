import test from "node:test";
import assert from "node:assert/strict";
import { createManagedOcrInstance } from "../src/managed-ocr.ts";

const LEASE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TOKEN = "ab".repeat(32);
const lease = { phase: "ready", managed: true, endpoint: "http://127.0.0.1:45876", version: "0.2.0", gpu: "Vulkan0 · AMD Radeon 780M Graphics", leaseId: LEASE, authToken: TOKEN };
const readyStatus = { phase: "ready", managed: true, endpoint: lease.endpoint, version: lease.version, gpu: lease.gpu };
const starting = { phase: "starting", managed: true };
const stopped = { phase: "stopped", managed: true };
const image = () => ({ data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]), mimeType: "image/png", width: 1100, height: 520 });
const never = new AbortController().signal;
const capture = promise => promise.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const reply = blocks => new Response(JSON.stringify({ ok: true, service: "tau-paddleocr-vl-local", version: "0.2.0", blocks }), { status: 200, headers: { "Content-Type": "application/json" } });

test("managed OCR leases the Tau-hosted engine once per task and releases it on dispose", async () => {
  const calls = []; const fetchCalls = [];
  const backend = { call: async (method, input, options) => { calls.push({ method, input, options }); if (method === "engine.start") return readyStatus; if (method === "engine.acquire") return lease; return stopped; } };
  const instance = createManagedOcrInstance(backend, async (url, init) => { fetchCalls.push({ url, init }); return reply([{ text: "托管引擎识别文本" }]); }, { pollIntervalMs: 1 });
  assert.deepEqual(await instance.recognize([image()], { signal: never }), [{ blocks: [{ text: "托管引擎识别文本" }] }]);
  assert.deepEqual(await instance.recognize([image()], { signal: never }), [{ blocks: [{ text: "托管引擎识别文本" }] }]);
  assert.deepEqual(calls.map(call => call.method), ["engine.start", "engine.acquire"]); assert.equal(calls[0].input, null); assert.equal(calls[0].options, undefined);
  assert.equal(fetchCalls.length, 2); assert.equal(fetchCalls[0].url, "http://127.0.0.1:45876/ocr"); assert.equal(fetchCalls[0].init.headers["Content-Length"], String(image().data.byteLength)); assert.equal(fetchCalls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(JSON.stringify(readyStatus).includes(TOKEN), false);
  await instance.dispose(); await instance.dispose();
  assert.deepEqual(calls.map(call => call.method), ["engine.start", "engine.acquire", "engine.release"]); assert.deepEqual(calls[2].input, { leaseId: LEASE });
});

test("slow warmup is awaited through short ready polls instead of one long acquisition call", async () => {
  const calls = []; let polls = 0;
  const backend = { call: async method => { calls.push(method); if (method === "engine.start") return starting; if (method === "engine.acquire") { polls += 1; return polls < 5 ? starting : lease; } return stopped; } };
  const instance = createManagedOcrInstance(backend, async () => reply([{ text: "慢启动完成" }]), { pollIntervalMs: 1 });
  assert.deepEqual(await instance.recognize([image()], { signal: never }), [{ blocks: [{ text: "慢启动完成" }] }]);
  assert.equal(calls.filter(method => method === "engine.start").length, 1);
  assert.deepEqual(calls, ["engine.start", "engine.acquire", "engine.acquire", "engine.acquire", "engine.acquire", "engine.acquire"]);
  await instance.dispose(); assert.equal(calls.at(-1), "engine.release");
});

test("a failed warmup is surfaced from polling without restarting or sending an image", async () => {
  const calls = []; let fetches = 0;
  const backend = { call: async method => { calls.push(method); if (method === "engine.start") return { phase: "starting", managed: true, message: "旧错误不遮蔽最终失败" }; if (method === "engine.acquire") return { phase: "failed", managed: true, message: "本机 OCR 引擎启动失败：缺少运行时" }; return stopped; } };
  const instance = createManagedOcrInstance(backend, async () => { fetches += 1; return reply([]); }, { pollIntervalMs: 1 });
  await assert.rejects(() => instance.recognize([image()], { signal: never }), /缺少运行时/);
  assert.deepEqual(calls, ["engine.start", "engine.acquire"]); assert.equal(fetches, 0); await instance.dispose();
});

test("authorization waiting resumes the same OCR job once the official backend leaves blocked state", async () => {
  const calls = []; let backendState = "blocked"; let fetches = 0;
  const backend = {
    getState: async () => ({ state: backendState }),
    call: async method => {
      calls.push(method);
      if (backendState === "blocked") throw new Error("后台尚未获得本机执行授权");
      if (method === "engine.start") return starting;
      if (method === "engine.acquire") return lease;
      return stopped;
    },
  };
  const instance = createManagedOcrInstance(backend, async () => { fetches += 1; return reply([{ text: "授权后自动完成" }]); }, { pollIntervalMs: 2 });
  const pending = capture(instance.recognize([image()], { signal: never }));
  await sleep(12);
  assert.equal(calls[0], "engine.start"); assert.equal(calls.filter(method => method === "engine.acquire").length, 0);
  backendState = "stopped";
  const outcome = await pending; assert.equal(outcome.ok, true); assert.deepEqual(outcome.value, [{ blocks: [{ text: "授权后自动完成" }] }]);
  assert.equal(fetches, 1); assert.equal(calls.filter(method => method === "engine.start").length, 2);
  assert.equal(calls.filter(method => method === "engine.acquire").length, 1); assert.equal(calls.includes("engine.release"), false);
  await instance.dispose(); assert.equal(calls.at(-1), "engine.release");
});

test("aborting while authorization is pending still warms after grant, then returns the late lease without sending an image", async () => {
  const calls = []; let backendState = "blocked"; let fetches = 0;
  const backend = {
    getState: async () => ({ state: backendState }),
    call: async (method, input) => {
      calls.push(method);
      if (backendState === "blocked") throw new Error("后台尚未获得本机执行授权");
      if (method === "engine.start") return starting;
      if (method === "engine.acquire") return lease;
      return stopped;
    },
  };
  const instance = createManagedOcrInstance(backend, async () => { fetches += 1; return reply([]); }, { pollIntervalMs: 2 });
  const after = new AbortController(); const lateReason = new DOMException("Tau cancelled job", "AbortError");
  const pending = capture(instance.recognize([image()], { signal: after.signal }));
  await sleep(10); after.abort(lateReason); await sleep(8);
  assert.equal(calls.includes("engine.release"), false);
  backendState = "stopped";
  const late = await pending; assert.equal(late.ok, false); assert.equal(late.error, lateReason); assert.equal(fetches, 0);
  assert.deepEqual(calls.filter(method => ["engine.acquire", "engine.release"].includes(method)), ["engine.acquire", "engine.release"]);
  assert.deepEqual(calls.at(-1), "engine.release");
});

test("disposing an instance stops authorization polling instead of leaking background work", async () => {
  let backendState = "blocked"; const calls = [];
  const backend = { getState: async () => ({ state: backendState }), call: async method => { calls.push(method); throw new Error("后台尚未获得本机执行授权"); } };
  const instance = createManagedOcrInstance(backend, async () => reply([]), { pollIntervalMs: 2 });
  const pending = capture(instance.recognize([image()], { signal: never }));
  await sleep(8); await instance.dispose(); const result = await pending;
  assert.equal(result.ok, false); backendState = "stopped"; await sleep(8);
  assert.equal(calls.filter(method => method === "engine.start").length, 1);
});

test("existing lease ownership is preserved when a task aborts during acquisition", async () => {
  const calls = []; let resolveLease; const pendingLease = new Promise(resolve => { resolveLease = resolve; }); const after = new AbortController(); let fetched = 0;
  const racing = createManagedOcrInstance({ call: async (method, input) => { calls.push({ method, input }); if (method === "engine.start") return starting; if (method === "engine.acquire") return pendingLease; return stopped; } }, async () => { fetched += 1; return reply([]); }, { pollIntervalMs: 1 });
  const pending = capture(racing.recognize([image()], { signal: after.signal })); await sleep(10); assert.deepEqual(calls.map(c => c.method), ["engine.start", "engine.acquire"]);
  const lateReason = new DOMException("Tau cancelled job", "AbortError"); after.abort(lateReason); resolveLease(lease);
  const late = await pending; assert.equal(late.ok, false); assert.equal(late.error, lateReason); assert.equal(fetched, 0);
  assert.deepEqual(calls.map(c => c.method), ["engine.start", "engine.acquire", "engine.release"]); assert.deepEqual(calls[2].input, { leaseId: LEASE });
});

test("engine acquisition failures surface unchanged and backend rejection on dispose is contained", async () => {
  const denied = new Error("后台调用超时，进程已回收"); let fetchCalls = 0;
  const unavailable = createManagedOcrInstance({ call: async () => { throw denied; } }, async () => { fetchCalls += 1; return reply([]); }, { pollIntervalMs: 1 });
  const outcome = await capture(unavailable.recognize([image()], { signal: never })); assert.equal(outcome.ok, false); assert.equal(outcome.error, denied); assert.equal(fetchCalls, 0); await unavailable.dispose();
  let releases = 0;
  const disposable = createManagedOcrInstance({ call: async method => { if (method === "engine.start") return readyStatus; if (method === "engine.acquire") return lease; releases += 1; throw new Error("后台已停止"); } }, async () => reply([]), { pollIntervalMs: 1 });
  await disposable.recognize([image()], { signal: never });
  await assert.doesNotReject(disposable.dispose()); assert.equal(releases, 1); await assert.doesNotReject(disposable.dispose()); assert.equal(releases, 1);
});

test("invalid backend addresses or lease responses fail closed", async () => {
  let fetched = 0; const badUrl = createManagedOcrInstance({ call: async method => method === "engine.start" ? { ...readyStatus, endpoint: "https://evil.example" } : { ...lease, endpoint: "https://evil.example" } }, async () => { fetched += 1; return reply([]); }, { pollIntervalMs: 1 });
  await assert.rejects(() => badUrl.recognize([image()], { signal: never }), /回环地址/); assert.equal(fetched, 0); await badUrl.dispose();
  let released = 0; const missingId = createManagedOcrInstance({ call: async method => { if (method === "engine.start") return readyStatus; if (method === "engine.acquire") return { ...lease, leaseId: "not-valid" }; released += 1; return {}; } }, async () => { fetched += 1; return reply([]); }, { pollIntervalMs: 1 });
  await assert.rejects(() => missingId.recognize([image()], { signal: never }), /租约无效/); assert.equal(fetched, 0); await missingId.dispose(); assert.equal(released, 0);
  const { authToken: _removed, ...tokenless } = lease; const missingToken = createManagedOcrInstance({ call: async method => method === "engine.start" ? readyStatus : tokenless }, async () => { fetched += 1; return reply([]); }, { pollIntervalMs: 1 });
  await assert.rejects(() => missingToken.recognize([image()], { signal: never }), /缺少.*访问令牌/); assert.equal(fetched, 0); await missingToken.dispose();
});
