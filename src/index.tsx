/* eslint-disable react-refresh/only-export-components -- 插件入口默认导出插件定义。 */
import { useEffect, useState } from "react";
import { definePlugin, type PluginContext, type PluginSettingsProps } from "@tau/plugins";
import "./styles.css";
import { parseEngineStatus, type EngineStatus } from "./engine-contract";
import { createManagedOcrInstance } from "./managed-ocr";

declare const __PLUGIN_META__: { id: string; name: string; version: string };

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message.slice(0, 2000) : "发生未知错误";
}

/** OCR 实例只按需向 Tau 后台申请引擎租约；不读取外部服务地址，也不自行启动进程。 */
function createPaddleVlInstance(context: PluginContext) {
  return createManagedOcrInstance({ call: (method, input, options) => context.backend.call(method, input, options) }, (input, init) => context.fetch(input, init));
}

function Settings({ context }: PluginSettingsProps) {
  const [status, setStatus] = useState<EngineStatus | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function refresh(options?: { signal?: AbortSignal }): Promise<void> {
    try {
      const next = parseEngineStatus(await context.backend.call("engine.status", null, options));
      setStatus(next);
      setProblem(null);
    } catch (error) {
      if (options?.signal?.aborted || context.signal.aborted) return;
      setProblem(errorText(error));
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void refresh({ signal: controller.signal });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- context 由 Tau 提供，仅在设置页重新挂载时读取状态。
  }, [context]);

  async function run(action: "engine.start" | "engine.stop"): Promise<void> {
    setBusy(true);
    setProblem(null);
    try {
      setStatus(parseEngineStatus(await context.backend.call(action, null)));
    } catch (error) {
      setProblem(errorText(error));
      try {
        setStatus(parseEngineStatus(await context.backend.call("engine.status", null)));
      } catch {
        /* 后台未授权或尚未启动时保留上方错误。 */
      }
    } finally {
      setBusy(false);
    }
  }

  const phase = status?.phase;
  const ready = phase === "ready";
  const starting = phase === "starting" || status === null && problem === null;
  const failed = problem !== null || phase === "failed";
  const tone = ready ? "tau-paddleocr-vl-health-ready" : failed ? "tau-paddleocr-vl-health-down" : "tau-paddleocr-vl-health-checking";
  return (
    <>
      <section className={`tau-paddleocr-vl-health tau-paddleocr-vl-engine ${tone}`} aria-live="polite">
        <div className="tau-paddleocr-vl-engine-head">
          <div className="tau-paddleocr-vl-engine-summary">
            {starting ? (
              <p className="tau-paddleocr-vl-health-title"><strong>正在启动本机引擎…</strong></p>
            ) : ready ? (
              <p className="tau-paddleocr-vl-health-title"><strong>本机引擎已就绪</strong>{status?.version ? ` · 服务 v${status.version}` : ""}{status?.gpu ? ` · ${status.gpu}` : ""}</p>
            ) : failed ? (
              <p className="tau-paddleocr-vl-health-title"><strong>本机引擎未就绪</strong></p>
            ) : (
              <p className="tau-paddleocr-vl-health-title"><strong>本机引擎按需启动</strong></p>
            )}
            <p className="tau-paddleocr-vl-health-detail">
              {starting && "首次加载约需 30–40 秒。Tau 正在准备识别引擎，不需要运行任何命令。"}
              {ready && (status?.managed ? "已由 Tau 托管。识别时自动复用，任务结束并空闲约 15 秒后自动释放显存。" : "检测到已手动启动的兼容服务，本次识别将直接使用它；Tau 不会结束手动启动的服务。")}
              {!starting && !ready && !failed && "发起识别时由 Tau 自动启动、等待就绪并托管；无需手动运行 start-local-ocr.cmd。"}
              {phase === "failed" && status?.message && !problem ? status.message : ""}
              {problem ? problem : ""}
            </p>
            {failed && (
              <p className="tau-paddleocr-vl-health-detail">
                本次识别未完成。可点「启动引擎」重试；若提示尚未找到运行时，请按 README 完成一次引擎安装，之后都由 Tau 自动管理。
              </p>
            )}
          </div>
          <div className="tau-paddleocr-vl-engine-actions">
            {ready && status?.managed && (
              <button type="button" className="tau-paddleocr-vl-settings-button" disabled={busy} onClick={() => void run("engine.stop")}>停止引擎</button>
            )}
            {!starting && !ready && (
              <button type="button" className="tau-paddleocr-vl-settings-button tau-paddleocr-vl-settings-button-primary" disabled={busy} onClick={() => void run("engine.start")}>启动引擎</button>
            )}
            <button type="button" className="tau-paddleocr-vl-settings-button" disabled={busy || starting} onClick={() => void refresh()}>重新检测</button>
          </div>
        </div>
      </section>
      <p className="tau-paddleocr-vl-settings-note">
        <strong>识别方式：</strong>在 Tau 的 OCR 设置中选择「PaddleOCR-VL-1.8 · 本机核显」。引擎在本机 AMD 核显的 Vulkan 上识别页面文字、阅读顺序和行内公式，版式分析在本机 CPU 上运行；页面只在本机处理。
      </p>
      <p className="tau-paddleocr-vl-settings-privacy">
        <strong>本机处理与能力边界：</strong>正式版 PaddleOCR 3.8.0 加载官方 PaddleOCR-VL-1.8-0.9B BF16 GGUF，由 llama.cpp Vulkan 后端推理。默认不识别图表和印章，真实教材精度取决于页面质量；当前 Tau OCR 通道返回纯文本块，不保留富 Markdown 排版。
      </p>
    </>
  );
}

export default definePlugin({
  ...__PLUGIN_META__,
  create: () => ({
    activate(context) {
      context.settings.register({
        id: "paddleocr-vl-local",
        title: "本机 PaddleOCR-VL 服务",
        description: "查看由 Tau 按需托管的本机推理引擎状态，或手动启动、停止引擎。",
        component: Settings,
      });
      context.ocr.register({
        id: context.pluginId,
        name: "PaddleOCR-VL-1.8 · 本机核显",
        processing: "local",
        create: () => createPaddleVlInstance(context),
      });
    },
  }),
});
