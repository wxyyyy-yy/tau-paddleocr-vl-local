import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SERVICE_URL, LOCAL_OCR_BUDGET_MS, LocalOcrError, LocalOcrTimeoutError, MAX_IMAGE_BYTES,
  buildOcrEndpoint, normalizeServiceUrl, probeLocalService, recognizeLocalImages,
} from "../src/local-ocr.ts";

const never = new AbortController().signal;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const image = (...bytes) => ({ data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, ...(bytes.length ? bytes : [1])]), mimeType: "image/png", width: 1100, height: 520 });
const config = { serviceUrl: DEFAULT_SERVICE_URL };
const json = (value, init = {}) => new Response(typeof value === "string" ? value : JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" }, ...init });
const ok = blocks => json({ ok: true, service: "tau-paddleocr-vl-local", version: "1.0.0", blocks });
const capture = promise => promise.then(value => ({ ok: true, value }), error => ({ ok: false, error }));

test("service URL accepts only explicit numeric IPv4 loopback addresses", () => {
  assert.equal(normalizeServiceUrl(DEFAULT_SERVICE_URL), "http://127.0.0.1:8765");
  assert.equal(normalizeServiceUrl("  http://127.0.0.1:8765///  "), "http://127.0.0.1:8765");
  assert.equal(normalizeServiceUrl("http://127.0.0.1:9000"), "http://127.0.0.1:9000");
  assert.equal(buildOcrEndpoint("http://127.0.0.1:8765/"), "http://127.0.0.1:8765/ocr");
  for (const bad of [
    "", "not a url", "http://localhost:8765", "http://127.0.0.1", "http://[::1]:8765",
    "http://192.168.1.8:8765", "http://10.0.0.2:8765", "https://127.0.0.1:8765",
    "https://free-oxr.somark.cn/api/v1", "http://user:pass@127.0.0.1:8765",
    "http://127.0.0.1:8765/ocr", "http://127.0.0.1:8765?x=1", "http://127.0.0.1:8765#x",
  ]) assert.throws(() => normalizeServiceUrl(bad), LocalOcrError, bad);
  assert.equal(normalizeServiceUrl.length, 1);
});

test("production defaults target the documented loopback service and Tau budget", () => {
  assert.equal(DEFAULT_SERVICE_URL, "http://127.0.0.1:8765");
  assert.equal(LOCAL_OCR_BUDGET_MS, 115_000);
  assert.equal(MAX_IMAGE_BYTES, 16 * 1024 * 1024);
});

test("pages are sent serially in order as raw PNG and responses map to indexed Tau blocks", async () => {
  const calls = []; let active = 0; let maxActive = 0;
  const images = [image(1), image(2, 2), image(3, 3, 3)];
  const controller = new AbortController();
  const fetchImpl = async (url, init) => {
    const index = calls.length; active += 1; maxActive = Math.max(maxActive, active); calls.push({ url, init });
    await sleep(index === 0 ? 20 : 5); active -= 1;
    return ok([{ text: `第 ${index + 1} 行甲`, confidence: 0.75, polygon: [{ x: 0.1, y: 0.2 }, { x: 0.5, y: 0.2 }, { x: 0.5, y: 0.3 }] }, { text: `line ${index + 1} b` }]);
  };
  const results = await recognizeLocalImages(images, config, { signal: controller.signal, fetchImpl });
  assert.equal(maxActive, 1); assert.equal(calls.length, 3);
  for (let index = 0; index < calls.length; index += 1) {
    const { url, init } = calls[index];
    assert.equal(url, "http://127.0.0.1:8765/ocr");
    assert.equal(init.method, "POST");
    assert.equal(init.headers["Content-Type"], "image/png");
    assert.equal(init.headers.Accept, "application/json");
    assert.equal(init.headers["Content-Length"], String(images[index].data.byteLength));
    assert.ok(init.signal instanceof AbortSignal); assert.equal(init.signal.aborted, false);
    assert.ok(init.body instanceof ArrayBuffer);
    assert.deepEqual(new Uint8Array(init.body), images[index].data);
  }
  assert.deepEqual(results, [1, 2, 3].map(page => ({ blocks: [
    { text: `第 ${page} 行甲`, confidence: 0.75, polygon: [{ x: 0.1, y: 0.2 }, { x: 0.5, y: 0.2 }, { x: 0.5, y: 0.3 }] },
    { text: `line ${page} b` },
  ] })));
});

test("blank results and blank blocks become an empty page; confidence and polygon values are sanitized", async () => {
  for (const blocks of [[], [{ text: " \n\t " }]]) {
    const results = await recognizeLocalImages([image(1)], config, { signal: never, fetchImpl: async () => ok(blocks) });
    assert.deepEqual(results, [{ blocks: [] }]);
  }
  const results = await recognizeLocalImages([image(1)], config, { signal: never, fetchImpl: async () => ok([
    { text: " 保留空白 ", confidence: 1.7, polygon: [{ x: -1, y: 2 }, { x: 0.5, y: 0.5 }, { x: 0.5, y: 0.9 }] },
    { text: "bad metadata still returns text", confidence: "high", polygon: [{ x: "a", y: 0 }] },
  ]) });
  assert.deepEqual(results, [{ blocks: [
    { text: " 保留空白 ", confidence: 1, polygon: [{ x: 0, y: 1 }, { x: 0.5, y: 0.5 }, { x: 0.5, y: 0.9 }] },
    { text: "bad metadata still returns text" },
  ] }]);
});

test("unsuccessful, malformed or schema-invalid service responses fail closed with readable errors", async t => {
  const cases = [
    ["HTTP 500 JSON error", () => json({ ok: false, error: { code: "ocr_failed", message: "本机 PaddleOCR-VL 识别失败，请查看服务窗口的日志。" } }, { status: 500 }), [/HTTP 500/, /识别失败/]],
    ["HTTP 415 JSON error", () => json({ ok: false, error: { message: "请以 image/png 原始请求体发送单页 PNG。" } }, { status: 415 }), [/HTTP 415/, /image\/png/]],
    ["HTTP 500 HTML body is not echoed", () => new Response("<html>secret localhost trace</html>", { status: 500 }), [/HTTP 500/]],
    ["HTTP 200 but ok false", () => json({ ok: false, error: { message: "engine unavailable" } }), [/识别失败：engine unavailable/]],
    ["invalid JSON", () => new Response("oops", { status: 200 }), [/无法解析/]],
    ["JSON array", () => json([]), [/无法解析/]],
    ["missing blocks", () => json({ ok: true }), [/缺少 blocks/]],
    ["blocks is not an array", () => json({ ok: true, blocks: "nope" }), [/缺少 blocks/]],
    ["block is not an object", () => ok(["text"]), [/识别块无效/]],
    ["block text is not a string", () => ok([{ text: 42 }]), [/识别块无效/]],
  ];
  for (const [name, makeResponse, patterns] of cases) {
    await t.test(name, async () => {
      let calls = 0;
      const error = await capture(recognizeLocalImages([image(1)], config, { signal: never, fetchImpl: async () => { calls += 1; return makeResponse(); } }));
      assert.equal(error.ok, false); assert.ok(error.error instanceof LocalOcrError); assert.equal(error.error.name, "LocalOcrError");
      assert.equal(calls, 1); for (const pattern of patterns) assert.match(error.error.message, pattern);
      if (name.includes("HTML")) assert.equal(error.error.message.includes("secret localhost trace"), false);
    });
  }
});

test("connection refusal, invalid images and invalid configuration fail without retrying or fetching", async () => {
  let calls = 0;
  const cause = new TypeError("fetch failed"); cause.cause = { code: "ECONNREFUSED" };
  const refused = await capture(recognizeLocalImages([image(1)], config, { signal: never, fetchImpl: async () => { calls += 1; throw cause; } }));
  assert.equal(refused.ok, false); assert.ok(refused.error instanceof LocalOcrError); assert.equal(calls, 1);
  for (const pattern of [/无法连接本机 PaddleOCR-VL 服务/, /http:\/\/127\.0\.0\.1:8765/, /本机服务未启动、已退出或端口不一致/, /ECONNREFUSED/, /仅安装或启用插件不会启动服务/, /start-local-ocr\.cmd/]) assert.match(refused.error.message, pattern);
  for (const badImage of [{ ...image(), mimeType: "image/jpeg" }, { ...image(), data: new Uint8Array() }, { ...image(), data: new Uint8Array(MAX_IMAGE_BYTES + 1) }]) {
    let imageCalls = 0;
    const error = await capture(recognizeLocalImages([badImage], config, { signal: never, fetchImpl: async () => { imageCalls += 1; return ok([]); } }));
    assert.equal(error.ok, false); assert.ok(error.error instanceof LocalOcrError); assert.equal(imageCalls, 0);
  }
  let invalidCalls = 0;
  const invalidUrl = await capture(recognizeLocalImages([image(1)], { serviceUrl: "https://example.com/v1" }, { signal: never, fetchImpl: async () => { invalidCalls += 1; return ok([]); } }));
  assert.equal(invalidUrl.ok, false); assert.ok(invalidUrl.error instanceof LocalOcrError); assert.match(invalidUrl.error.message, /127\.0\.0\.1/); assert.equal(invalidCalls, 0);
});

test("Tau abort in flight or after a late response is propagated unchanged and never retried", async () => {
  const controller = new AbortController(); let calls = 0; let requestSignal;
  const pending = capture(recognizeLocalImages([image(1), image(2)], config, { signal: controller.signal, fetchImpl: (_url, init) => { calls += 1; requestSignal = init.signal; return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })); } }));
  await sleep(15); assert.equal(calls, 1);
  const reason = new DOMException("Tau cancelled local OCR", "AbortError"); controller.abort(reason);
  const outcome = await pending; assert.equal(outcome.ok, false); assert.equal(outcome.error, reason); assert.equal(outcome.error.name, "AbortError"); assert.equal(requestSignal.aborted, true); assert.equal(calls, 1);
  const second = new AbortController(); let release;
  const late = capture(recognizeLocalImages([image(1)], config, { signal: second.signal, fetchImpl: async () => new Promise(resolve => { release = () => resolve(ok([{ text: "late" }])); }) }));
  await sleep(10); const lateReason = new DOMException("Plugin deactivated", "AbortError"); second.abort(lateReason); release();
  const lateOutcome = await late; assert.equal(lateOutcome.ok, false); assert.equal(lateOutcome.error, lateReason);
});

test("a hung page times out, aborts its request signal and does not start later pages", async () => {
  let calls = 0; let requestSignal; const started = Date.now();
  const outcome = await capture(recognizeLocalImages([image(1), image(2)], config, { signal: never, budgetMs: 200, fetchImpl: (_url, init) => { calls += 1; requestSignal = init.signal; return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })); } }));
  const elapsed = Date.now() - started;
  assert.equal(outcome.ok, false); assert.ok(outcome.error instanceof LocalOcrTimeoutError); assert.equal(outcome.error.name, "LocalOcrTimeoutError");
  assert.match(outcome.error.message, /本机 PaddleOCR-VL 识别超时/); assert.match(outcome.error.message, /第 1\/2 页/); assert.equal(calls, 1); assert.equal(requestSignal.aborted, true);
  assert.ok(elapsed >= 50 && elapsed < 1000, `timeout elapsed ${elapsed}ms`);
});

test("empty input returns an empty array without network access", async () => {
  let calls = 0; const results = await recognizeLocalImages([], config, { signal: never, fetchImpl: async () => { calls += 1; return ok([]); } });
  assert.deepEqual(results, []); assert.equal(calls, 0);
});

test("health probe reports ready local service metadata using only GET /health", async () => {
  const calls = [];
  const status = await probeLocalService(DEFAULT_SERVICE_URL, { signal: never, timeoutMs: 500, fetchImpl: async (url, init) => { calls.push({ url, init }); return json({ ok: true, ready: true, version: "0.1.2", engine: "PaddleOCR 3.8.0 · Vulkan", gpu: "Vulkan0 · AMD Radeon 780M Graphics", extra: "ignored" }); } });
  assert.deepEqual(status, { ready: true, version: "0.1.2", engine: "PaddleOCR 3.8.0 · Vulkan", gpu: "Vulkan0 · AMD Radeon 780M Graphics" });
  assert.equal(calls.length, 1); assert.equal(calls[0].url, "http://127.0.0.1:8765/health"); assert.equal(calls[0].init.method, "GET"); assert.equal(calls[0].init.body, undefined);
  assert.equal(calls[0].init.headers.Accept, "application/json"); assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test("health probe distinguishes a stopped service, wrong HTTP service and not-ready responses", async t => {
  const cases = [
    ["stopped service", async () => { const error = new TypeError("fetch failed"); error.cause = { code: "ECONNREFUSED" }; throw error; }, [/无法连接本机 OCR 服务/, /http:\/\/127\.0\.0\.1:8765/, /服务未启动、已退出/, /ECONNREFUSED/]],
    ["HTTP error", async () => json({ ok: false }, { status: 503, statusText: "Service Unavailable" }), [/健康检查失败/, /HTTP 503/, /查看服务窗口/]],
    ["HTML from another server", async () => new Response("<html>another app</html>"), [/不是已就绪的 PaddleOCR-VL 本机服务/, /核对设置里的端口/]],
    ["JSON not ready", async () => json({ ok: true, ready: false }), [/不是已就绪的 PaddleOCR-VL 本机服务/]],
    ["wrong ok", async () => json({ ok: false, ready: true }), [/不是已就绪的 PaddleOCR-VL 本机服务/]],
  ];
  for (const [name, fetchImpl, patterns] of cases) {
    await t.test(name, async () => {
      const status = await probeLocalService(DEFAULT_SERVICE_URL, { signal: never, timeoutMs: 500, fetchImpl });
      assert.equal(status.ready, false); for (const pattern of patterns) assert.match(status.problem, pattern);
      assert.equal("version" in status, false); assert.equal("engine" in status, false);
    });
  }
});

test("health probe times out without hanging and respects caller abort", async () => {
  let requestSignal; const started = Date.now();
  const status = await probeLocalService(DEFAULT_SERVICE_URL, { signal: never, timeoutMs: 80, fetchImpl: (_url, init) => { requestSignal = init.signal; return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })); } });
  const elapsed = Date.now() - started;
  assert.equal(status.ready, false); assert.match(status.problem, /连接检测超时/); assert.match(status.problem, /127\.0\.0\.1:8765/); assert.equal(requestSignal.aborted, true);
  assert.ok(elapsed >= 30 && elapsed < 500, `probe timeout elapsed ${elapsed}ms`);
  const controller = new AbortController(); const reason = new DOMException("settings closed", "AbortError");
  const pending = capture(probeLocalService(DEFAULT_SERVICE_URL, { signal: controller.signal, timeoutMs: 1000, fetchImpl: (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })) }));
  await sleep(10); controller.abort(reason); const outcome = await pending;
  assert.equal(outcome.ok, false); assert.equal(outcome.error, reason);
});
