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
  recognizeLocalImages,
} from "./local-ocr";

declare const __PLUGIN_META__: { id: string; name: string; version: string };

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "发生未知错误";
}

/** OCR 的 create() 不收配置；每次任务从插件设置读取仅回环的服务地址。 */
function createRapidOcrInstance(context: PluginContext): OCRInstance {
  return {
    async recognize(images: readonly OCRImage[], options: { signal: AbortSignal }): Promise<OCRResult[]> {
      const { signal } = options;
      signal.throwIfAborted();
      const storedUrl = await context.storage.get(SERVICE_URL_STORAGE_KEY);
      signal.throwIfAborted();
      if (storedUrl !== undefined && typeof storedUrl !== "string") {
        throw new LocalOcrError("已保存的本机服务地址格式无效，请在「本机 RapidOCR 服务」设置中重新保存。");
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
      <SettingRow
        id="tau-rapidocr-url-row"
        title="本机服务地址"
        description={
          <>
            只接受 <code>http://127.0.0.1:端口</code>，默认 <code>{DEFAULT_SERVICE_URL}</code>。
            端口须与启动本机服务时一致；不接受 localhost、局域网或公网地址，以保证页面不离开本机。
          </>
        }
      >
        <div className="tau-rapidocr-settings-field">
          <Input
            id="tau-rapidocr-service-url"
            type="url"
            value={draft}
            placeholder={DEFAULT_SERVICE_URL}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={problem !== undefined}
            aria-describedby={problem ? "tau-rapidocr-url-error" : undefined}
            onChange={event => setDraft(event.target.value)}
          />
          {problem && (
            <p id="tau-rapidocr-url-error" className="tau-rapidocr-settings-note tau-rapidocr-settings-error" role="alert">
              {problem}
            </p>
          )}
        </div>
      </SettingRow>
      <p className="tau-rapidocr-settings-note">
        <strong>首次使用：</strong>先在本项目根目录运行 <code>start-local-ocr.cmd</code>，等窗口显示「引擎就绪」，再在 Tau 中选择「RapidOCR · 本机 GPU」。
        服务只监听 127.0.0.1，按 Ctrl+C 即可停止。
      </p>
      <p className="tau-rapidocr-settings-privacy">
        <strong>本机处理与能力边界：</strong>RapidOCR 加载百度的 PP-OCRv6 small 模型，通过 ONNX Runtime DirectML 在本机 AMD 核显上推理。插件仅把页面 PNG 发到你填写的回环地址，不访问互联网；服务只在内存中处理页面，不保存图像或结果。
        它输出按行文字与置信度，不提供 OXR 的版面重建、LaTeX 公式或 Markdown 表格；复杂公式通常只会变成普通 Unicode 文字。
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
  if (loadError) return <p className="tau-rapidocr-settings-note tau-rapidocr-settings-error" role="alert">无法读取本机 OCR 设置：{loadError}</p>;
  if (saved === null) return <p className="tau-rapidocr-settings-note" role="status">正在读取本机 OCR 设置…</p>;
  return <SettingsForm context={context} saved={saved} onSaved={setSaved} />;
}

export default definePlugin({
  ...__PLUGIN_META__,
  create: () => ({
    activate(context) {
      context.settings.register({
        id: "rapidocr-local",
        title: "本机 RapidOCR 服务",
        description: "配置只在本机回环地址运行的 RapidOCR 服务。",
        component: Settings,
      });
      context.ocr.register({
        id: context.pluginId,
        name: "RapidOCR · 本机 GPU",
        processing: "local",
        create: () => createRapidOcrInstance(context),
      });
    },
  }),
});
