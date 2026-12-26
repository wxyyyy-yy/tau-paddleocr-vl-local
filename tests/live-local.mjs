// 可选的本机实测：仅访问 127.0.0.1 上的 PaddleOCR-VL 服务，只发送项目内自绘合成 PNG。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DEFAULT_SERVICE_URL, recognizeLocalImages } from "../src/local-ocr.ts";
if (process.env.LOCAL_OCR_LIVE !== "1") { console.log("已跳过本机服务实测。先运行 start-local-ocr.cmd，再设置 LOCAL_OCR_LIVE=1 执行 pnpm test:live。"); process.exit(0); }
const serviceUrl = process.env.LOCAL_OCR_URL || DEFAULT_SERVICE_URL;
const health = await (await fetch(`${serviceUrl}/health`)).json();
console.log("HEALTH", JSON.stringify(health));
assert.equal(health.ok, true);
assert.equal(health.backend, "llama-cpp-server");
assert.equal(health.accelerator, "Vulkan GPU (PaddleOCR-VL-1.8 recognition VLM)");
assert.equal(health.gpu_layers, "19/19");
assert.match(health.gpu, /^Vulkan\d+ · AMD Radeon 780M Graphics$/);
assert.match(health.layout_device, /^cpu /);
const bytes = new Uint8Array(await readFile(new URL("./fixtures/synthetic-page.png", import.meta.url)));
const started = performance.now();
const results = await recognizeLocalImages([{ data: bytes, mimeType: "image/png", width: 1100, height: 520 }], { serviceUrl }, { signal: new AbortController().signal, fetchImpl: (input, init) => fetch(input, init) });
const elapsedMs = Math.round(performance.now() - started);
assert.equal(results.length, 1); assert.ok(results[0].blocks.length >= 5);
const text = results[0].blocks.map(block => block.text).join("\n");
console.log(JSON.stringify({ serviceUrl, elapsedMs, blockCount: results[0].blocks.length, first: results[0].blocks[0], text }, null, 2));
for (const expected of ["OXR API", "Synthetic probe page", "$ a^2 + b^2 = c^2 $", "END OF PROBE"]) assert.ok(text.includes(expected), `missing ${expected}`);
assert.ok(results[0].blocks.every(block => !("confidence" in block) && block.polygon?.length === 4));
console.log("LIVE_PADDLE_VL_VULKAN_OK");
