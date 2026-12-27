import test from "node:test";
import assert from "node:assert/strict";
import { createManagedOcrInstance } from "../src/managed-ocr.ts";

const LEASE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const lease = { phase: "ready", managed: true, endpoint: "http://127.0.0.1:45876", version: "0.2.0", gpu: "Vulkan0 · AMD Radeon 780M Graphics", leaseId: LEASE };
const image = () => ({ data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]), mimeType: "image/png", width: 1100, height: 520 });
const never = new AbortController().signal;
const capture = promise => promise.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const reply = blocks => new Response(JSON.stringify({ ok: true, service: "tau-paddleocr-vl-local", version: "0.2.0", blocks }), { status: 200, headers: { "Content-Type": "application/json" } });

test("managed OCR leases the Tau-hosted engine once per task and releases it on dispose", async () => {
  const calls = []; const fetchCalls = [];
  const backend = { call: async (method, input, options) => { calls.push({ method, input, options }); return method === "engine.acquire" ? lease : { phase: "stopped", managed: true }; } };
  const instance = createManagedOcrInstance(backend, async (url, init) => { fetchCalls.push({ url, init }); return reply([{ text: "托管引擎识别文本" }]); });
  assert.deepEqual(await instance.recognize([image()], { signal: never }), [{ blocks: [{ text: "托管引擎识别文本" }] }]);
  assert.deepEqual(await instance.recognize([image()], { signal: never }), [{ blocks: [{ text: "托管引擎识别文本" }] }]);
  assert.deepEqual(calls.map(call => call.method), ["engine.acquire"]); assert.equal(calls[0].input, null); assert.equal(calls[0].options, undefined);
  assert.equal(fetchCalls.length, 2); assert.equal(fetchCalls[0].url, "http://127.0.0.1:45876/ocr"); assert.equal(fetchCalls[0].init.headers["Content-Length"], String(image().data.byteLength));
  await instance.dispose(); await instance.dispose();
  assert.deepEqual(calls.map(call => call.method), ["engine.acquire", "engine.release"]); assert.deepEqual(calls[1].input, { leaseId: LEASE });
});

test("aborting before or while waiting for the engine never leaks a lease or sends an image", async () => {
  const before = []; const pre = new AbortController(); const reason = new DOMException("cancelled before", "AbortError"); pre.abort(reason);
  const instance = createManagedOcrInstance({ call: async method => { before.push(method); return lease; } }, async () => { throw new Error("must not fetch"); });
  const early = await capture(instance.recognize([image()], { signal: pre.signal })); assert.equal(early.ok, false); assert.equal(early.error, reason); assert.deepEqual(before, []);
  const calls = []; let resolveAcquire; const pendingAcquire = new Promise(resolve => { resolveAcquire = resolve; }); const after = new AbortController(); let fetched = 0;
  const racing = createManagedOcrInstance({ call: async (method, input) => { calls.push({ method, input }); return method === "engine.acquire" ? pendingAcquire : { phase: "stopped", managed: true }; } }, async () => { fetched += 1; return reply([]); });
  const pending = capture(racing.recognize([image()], { signal: after.signal })); await tick(); assert.deepEqual(calls.map(c => c.method), ["engine.acquire"]);
  const lateReason = new DOMException("Tau cancelled job", "AbortError"); after.abort(lateReason); resolveAcquire(lease);
  const late = await pending; assert.equal(late.ok, false); assert.equal(late.error, lateReason); assert.equal(fetched, 0);
  assert.deepEqual(calls.map(c => c.method), ["engine.acquire", "engine.release"]); assert.deepEqual(calls[1].input, { leaseId: LEASE });
});

test("engine acquisition failures surface unchanged and backend rejection on dispose is contained", async () => {
  const denied = new Error("本机后台未获授权"); let fetchCalls = 0;
  const unavailable = createManagedOcrInstance({ call: async () => { throw denied; } }, async () => { fetchCalls += 1; return reply([]); });
  const outcome = await capture(unavailable.recognize([image()], { signal: never })); assert.equal(outcome.ok, false); assert.equal(outcome.error, denied); assert.equal(fetchCalls, 0); await unavailable.dispose();
  let releases = 0;
  const disposable = createManagedOcrInstance({ call: async method => { if (method === "engine.acquire") return lease; releases += 1; throw new Error("后台已停止"); } }, async () => reply([]));
  await disposable.recognize([image()], { signal: never });
  await assert.doesNotReject(disposable.dispose()); assert.equal(releases, 1); await assert.doesNotReject(disposable.dispose()); assert.equal(releases, 1);
});

test("invalid backend addresses or lease responses fail closed", async () => {
  let fetched = 0; const badUrl = createManagedOcrInstance({ call: async method => method === "engine.acquire" ? { ...lease, endpoint: "https://evil.example" } : {} }, async () => { fetched += 1; return reply([]); });
  await assert.rejects(() => badUrl.recognize([image()], { signal: never }), /回环地址/); assert.equal(fetched, 0); await badUrl.dispose();
  let released = 0; const missingId = createManagedOcrInstance({ call: async method => { if (method === "engine.acquire") return { ...lease, leaseId: "not-valid" }; released += 1; return {}; } }, async () => { fetched += 1; return reply([]); });
  await assert.rejects(() => missingId.recognize([image()], { signal: never }), /租约无效/); assert.equal(fetched, 0); await missingId.dispose(); assert.equal(released, 0);
});
