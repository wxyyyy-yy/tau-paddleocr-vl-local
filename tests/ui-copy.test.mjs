import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ENGINE_MANUAL_PREWARM_COPY, ENGINE_READY_MANAGED_COPY, ENGINE_STARTING_COPY } from "../src/engine-copy.ts";

test("settings startup copy matches measured cold start and the 180 second budget", () => {
  assert.match(ENGINE_STARTING_COPY, /通常需要数十秒/);
  assert.match(ENGINE_STARTING_COPY, /可能超过 90 秒/);
  assert.match(ENGINE_STARTING_COPY, /默认最多等待约 180 秒/);
  assert.doesNotMatch(ENGINE_STARTING_COPY, /30\s*[–-]\s*40\s*秒/);
});

test("ready copy explains automatic warmup, session lifetime, and post-stop on-demand cleanup", () => {
  assert.match(ENGINE_READY_MANAGED_COPY, /Tau 启动后自动预热/);
  assert.match(ENGINE_READY_MANAGED_COPY, /使用后保持就绪/);
  assert.match(ENGINE_READY_MANAGED_COPY, /直到点击「停止引擎」、停用插件或退出 Tau/);
  assert.match(ENGINE_READY_MANAGED_COPY, /手动停止后.*按需启动.*空闲约 15 秒后释放显存/);
});

test("prewarm copy says manual click is optional after automatic app-ready warmup", () => {
  assert.match(ENGINE_MANUAL_PREWARM_COPY, /启动并获本机执行授权后会自动预热引擎/);
  assert.match(ENGINE_MANUAL_PREWARM_COPY, /通常无需手动操作/);
  assert.match(ENGINE_MANUAL_PREWARM_COPY, /也可以点「启动引擎」立即重新预热/);
});

test("README describes automatic warmup, session lifetime, and the remaining host timeout", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.doesNotMatch(readme, /30\s*[–-]\s*40\s*秒/);
  assert.doesNotMatch(readme, /30\s*[–-]\s*70\s*秒/);
  assert.match(readme, /可能超过 90 秒/);
  assert.match(readme, /默认最多等待约 180 秒/);
  assert.match(readme, /启动并获本机执行授权后自动预热/);
  assert.match(readme, /约 120 秒/);
  assert.match(readme, /使用后保持就绪/);
  assert.doesNotMatch(readme, /建议先到插件设置点「启动引擎」提前预热/);
});

test("manifest opts into Tau app-ready lifecycle for automatic warmup", () => {
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.version, "0.2.1");
  assert.equal(manifest.backend.activation, "app-ready");
  assert.equal(manifest.backend.lifetime, "persistent");
  const backend = readFileSync(new URL("../src/backend.ts", import.meta.url), "utf8");
  const dispose = backend.indexOf("ctx.register({ dispose: () => manager.dispose() });");
  const warm = backend.indexOf("manager.beginStart();");
  assert.ok(dispose >= 0 && warm > dispose, "backend must kick off background warmup after registering lifecycle hooks");
});
