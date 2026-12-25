// 可选的联网本机实测：仅访问 127.0.0.1 上的 RapidOCR 服务，只发送项目内自绘合成 PNG。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DEFAULT_SERVICE_URL, recognizeLocalImages } from "../src/local-ocr.ts";
if (process.env.LOCAL_OCR_LIVE !== "1") { console.log("已跳过本机服务实测。先运行 start-local-ocr.cmd，再设置 LOCAL_OCR_LIVE=1 执行 pnpm test:live。"); process.exit(0); }
const serviceUrl = process.env.LOCAL_OCR_URL || DEFAULT_SERVICE_URL;
const health = await (await fetch(`${serviceUrl}/health`)).json();
console.log("HEALTH", JSON.stringify(health));
assert.equal(health.ok, true); assert.equal(health.accelerator, "DirectML GPU"); assert.equal(health.providers[0], "DmlExecutionProvider");
const bytes = new Uint8Array(await readFile(new URL("./fixtures/synthetic-page.png", import.meta.url)));
const started = performance.now();
const results = await recognizeLocalImages([{ data: bytes, mimeType: "image/png", width: 1100, height: 520 }], { serviceUrl }, { signal: new AbortController().signal, fetchImpl: (input, init) => fetch(input, init) });
const elapsedMs = Math.round(performance.now() - started);
assert.equal(results.length, 1); assert.ok(results[0].blocks.length >= 5);
const text = results[0].blocks.map(block => block.text).join("\n");
console.log(JSON.stringify({ serviceUrl, elapsedMs, blockCount: results[0].blocks.length, first: results[0].blocks[0], text }, null, 2));
for (const expected of ["OXR API", "Synthetic probe page", "a² + b² = c²", "END OF PROBE"]) assert.ok(text.includes(expected), `missing ${expected}`);
console.log("LIVE_GPU_OK");
