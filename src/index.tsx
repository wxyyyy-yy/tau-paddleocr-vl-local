/* eslint-disable react-refresh/only-export-components -- 插件入口默认导出插件定义。 */
import { useEffect, useState } from "react";
import {
  definePlugin,
  useSettingsDraft,
  type OCRImage,
  type OCRInstance,
  type OCRResult,
  type PluginContext,
  type PluginSettingsProps,
} from "@tau/plugins";
import { Input, SettingRow } from "@tau/ui";
import "./styles.css";
import {
  DEFAULT_SERVICE_URL,
  LocalOcrError,
  SERVICE_URL_STORAGE_KEY,
  normalizeServiceUrl,
  probeLocalService,
  recognizeLocalImages,
  type LocalServiceStatus,
} from "./local-ocr";

declare const __PLUGIN_META__: { id: string; name: string; version: string };

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "发生未知错误";
}

/** OCR 的 create() 不收配置；每次任务从插件设置读取仅回环的服务地址。 */
function createPaddleVlInstance(context: PluginContext): OCRInstance {
  return {
    async recognize(images: readonly OCRImage[], options: { signal: AbortSignal }): Promise<OCRResult[]> {
      const { signal } = options;
      signal.throwIfAborted();
      const storedUrl = await context.storage.get(SERVICE_URL_STORAGE_KEY);
      signal.throwIfAborted();
      if (storedUrl !== undefined && typeof storedUrl !== "string") {
        throw new LocalOcrError("已保存的本机服务地址格式无效，请在「本机 PaddleOCR-VL 服务」设置中重新保存。");
      }
      const serviceUrl = typeof storedUrl === "string" && storedUrl.trim() ? storedUrl : DEFAULT_SERVICE_URL;
      return recognizeLocalImages(images, { serviceUrl }, { signal, fetchImpl: (input, init) => context.fetch(input, init) });
    },
  };
}

function SettingsForm({ context, saved, onSaved }: { context: PluginContext; saved: string; onSaved: (next: string) => void }) {
  const [draft, setDraft] = useState(saved);
  const trimmed = draft.trim();
  let problem: string | undefined;
  try {
    normalizeServiceUrl(trimmed);
  } catch (error) {
    problem = errorText(error);
  }
  const dirty = trimmed !== saved;

  const [health, setHealth] = useState<LocalServiceStatus | null>(null);
  const [healthRound, setHealthRound] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setHealth(null);
    probeLocalService(saved, {
      signal: AbortSignal.any([context.signal, controller.signal]),
      fetchImpl: (input, init) => context.fetch(input, init),
    }).then(
      status => {
        if (!cancelled && !context.signal.aborted) setHealth(status);
      },
      error => {
        if (!cancelled && !context.signal.aborted) {
          setHealth({ ready: false, problem: `无法读取本机服务状态：${errorText(error)}` });
        }
      }
    );
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [context, saved, healthRound]);

  useSettingsDraft({
    dirty,
    errors: problem ? 1 : 0,
    changes: dirty ? [{ label: "本机服务地址", from: saved, to: trimmed }] : [],
    save: async () => {
      const normalized = normalizeServiceUrl(trimmed);
      await context.storage.set(SERVICE_URL_STORAGE_KEY, normalized);
      setDraft(normalized);
      onSaved(normalized);
      return "已保存。之后发起的本机识别会使用这个回环地址。";
    },
    reset: () => setDraft(saved),
  });

  return (
    <>
      <div
        className={`tau-paddleocr-vl-health ${health === null ? "tau-paddleocr-vl-health-checking" : health.ready ? "tau-paddleocr-vl-health-ready" : "tau-paddleocr-vl-health-down"}`}
        role={health !== null && !health.ready ? "alert" : "status"}
        aria-live="polite"
      >
        {health === null ? (
          <p className="tau-paddleocr-vl-health-title">正在检测本机服务…</p>
        ) : health.ready ? (
          <p className="tau-paddleocr-vl-health-title">
            <strong>本机服务已连接</strong>
            {health.version ? ` · 服务 v${health.version}` : ""}{health.gpu ? ` · ${health.gpu}` : ""}
          </p>
        ) : (
          <>
            <p className="tau-paddleocr-vl-health-title"><strong>本机服务未就绪</strong></p>
            <p className="tau-paddleocr-vl-health-detail">{health.problem}</p>
            <p className="tau-paddleocr-vl-health-detail">仅安装或启用插件不会启动本机服务。请先在配套的本机项目根目录运行 <code>start-local-ocr.cmd</code>，等待窗口显示「引擎就绪」，再点「重新检测」。</p>
          </>
        )}
        <button
          type="button"
          className="tau-paddleocr-vl-settings-button"
          disabled={health === null}
          onClick={() => setHealthRound(round => round + 1)}
        >
          {health === null ? "检测中…" : "重新检测"}
        </button>
      </div>
      <SettingRow
        id="tau-paddleocr-vl-url-row"
        title="本机服务地址"
        description={
          <>
            只接受 <code>http://127.0.0.1:端口</code>，默认 <code>{DEFAULT_SERVICE_URL}</code>。
            端口须与启动本机服务时一致；不接受 localhost、局域网或公网地址，以保证页面不离开本机。
          </>
        }
      >
        <div className="tau-paddleocr-vl-settings-field">
          <Input
            id="tau-paddleocr-vl-service-url"
            type="url"
            value={draft}
            placeholder={DEFAULT_SERVICE_URL}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={problem !== undefined}
            aria-describedby={problem ? "tau-paddleocr-vl-url-error" : undefined}
            onChange={event => setDraft(event.target.value)}
          />
          {problem && (
            <p id="tau-paddleocr-vl-url-error" className="tau-paddleocr-vl-settings-note tau-paddleocr-vl-settings-error" role="alert">
              {problem}
            </p>
          )}
        </div>
      </SettingRow>
      <p className="tau-paddleocr-vl-settings-note">
        <strong>首次使用：</strong>仅安装或启用插件不会启动本机服务。请先在配套的本机项目根目录运行 <code>start-local-ocr.cmd</code>，等窗口显示「引擎就绪」，再在 Tau 中选择「PaddleOCR-VL-1.8 · 本机核显」。
        服务只监听 127.0.0.1，按 Ctrl+C 即可停止；保存新地址后会自动重新检测连接。
      </p>
      <p className="tau-paddleocr-vl-settings-privacy">
        <strong>本机处理与能力边界：</strong>正式版 PaddleOCR 3.8.0 加载官方 PaddleOCR-VL-1.8-0.9B BF16 GGUF，由 llama.cpp 的 Vulkan 后端在本机 AMD 核显上完成识别；PP-DocLayoutV4 版式分析在 CPU 上运行。插件仅把页面 PNG 发到你填写的回环地址；服务只在内存中处理页面，不保存图像或结果，推理时不访问互联网。
        服务保留阅读顺序、行内公式等文本块，也可生成 Markdown；Tau 的 OCR 通道只接收纯文本块，不保留富 Markdown 排版。默认不识别图表和印章，真实教材精度取决于页面质量。
      </p>
    </>
  );
}

function Settings({ context }: PluginSettingsProps) {
  const [saved, setSaved] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void context.storage.get(SERVICE_URL_STORAGE_KEY).then(
      value => {
        if (cancelled || context.signal.aborted) return;
        if (value !== undefined && typeof value !== "string") {
          setLoadError("已保存的本机服务地址格式无效，请重新填写并保存。");
          return;
        }
        setSaved(typeof value === "string" && value.trim() ? value : DEFAULT_SERVICE_URL);
      },
      error => {
        if (!cancelled && !context.signal.aborted) setLoadError(errorText(error));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [context]);
  if (loadError) return <p className="tau-paddleocr-vl-settings-note tau-paddleocr-vl-settings-error" role="alert">无法读取本机 OCR 设置：{loadError}</p>;
  if (saved === null) return <p className="tau-paddleocr-vl-settings-note" role="status">正在读取本机 OCR 设置…</p>;
  return <SettingsForm context={context} saved={saved} onSaved={setSaved} />;
}

export default definePlugin({
  ...__PLUGIN_META__,
  create: () => ({
    activate(context) {
      context.settings.register({
        id: "paddleocr-vl-local",
        title: "本机 PaddleOCR-VL 服务",
        description: "配置只在本机回环地址运行的 PaddleOCR-VL-1.8 核显服务。",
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
