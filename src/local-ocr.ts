import type { OCRBlock, OCRImage, OCRResult } from "@tau/plugins";

/** 本机 PaddleOCR-VL 服务的默认回环地址。 */
export const DEFAULT_SERVICE_URL = "http://127.0.0.1:8765";
export const SERVICE_URL_STORAGE_KEY = "serviceUrl";
/** 与宿主约 120 秒的单次识别预算保留 5 秒余量。 */
export const LOCAL_OCR_BUDGET_MS = 115_000;
export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class LocalOcrError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalOcrError";
  }
}

export class LocalOcrTimeoutError extends LocalOcrError {
  constructor(message: string) {
    super(message);
    this.name = "LocalOcrTimeoutError";
  }
}

export interface LocalOcrConfig {
  serviceUrl: string;
  /** 托管引擎的启动期临时令牌，仅随当前 OCR 调用发送。 */
  authToken?: string;
}

export const AUTH_TOKEN_PATTERN = /^[a-f0-9]{64}$/;

export interface LocalRecognizeOptions {
  signal: AbortSignal;
  fetchImpl: FetchLike;
  /** 以下仅用于测试；生产使用常量默认值。 */
  budgetMs?: number;
}

interface HttpResult {
  ok: boolean;
  status: number;
  statusText: string;
  text: string;
}

const LOOPBACK = "127.0.0.1";

/**
 * 只接受 http://127.0.0.1:端口；拒绝 localhost、局域网与公网主机、HTTPS、路径、查询和凭据。
 * 这是 processing:"local" 的边界：页面只能发往本机 IPv4 回环地址。
 */
export function normalizeServiceUrl(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) throw new LocalOcrError("本机服务地址不能为空。");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new LocalOcrError("本机服务地址不是有效的网址。");
  }
  if (url.protocol !== "http:" || url.hostname !== LOOPBACK || !url.port) {
    throw new LocalOcrError("为保证识别只在本机进行，服务地址只允许 http://127.0.0.1:端口（例如 http://127.0.0.1:8765）。");
  }
  if (url.username || url.password || url.search || url.hash || url.pathname.replace(/\/+$/, "") !== "") {
    throw new LocalOcrError("本机服务地址只填写协议、127.0.0.1 和端口，不要带路径、账号或查询参数。");
  }
  return url.origin;
}

export function buildOcrEndpoint(serviceUrl: unknown): string {
  return `${normalizeServiceUrl(serviceUrl)}/ocr`;
}

export interface LocalServiceStatus {
  ready: boolean;
  version?: string;
  engine?: string;
  gpu?: string;
  /** 未就绪时面向上一步操作的用户提示；绝不包含页面或识别文本。 */
  problem?: string;
}

/** 只读探测 GET /health：仅报告服务是否可用，不发送图片、不自动启动进程。 */
export async function probeLocalService(
  serviceUrl: unknown,
  options: { signal: AbortSignal; fetchImpl: FetchLike; timeoutMs?: number }
): Promise<LocalServiceStatus> {
  const origin = normalizeServiceUrl(serviceUrl);
  const { signal, fetchImpl } = options;
  const timeoutMs = options.timeoutMs ?? 4500;
  throwIfAborted(signal);
  const timeoutController = new AbortController();
  const timer = setTimeout(() => {
    timeoutController.abort(new DOMException("Local OCR health check timed out", "TimeoutError"));
  }, Math.max(1, Math.ceil(timeoutMs)));
  try {
    const response = await fetchImpl(`${origin}/health`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.any([signal, timeoutController.signal]),
    });
    const text = await response.text();
    if (signal.aborted) throw abortReason(signal);
    if (timeoutController.signal.aborted) {
      return { ready: false, problem: `本机 OCR 服务连接检测超时（${origin}）。请确认服务窗口没有卡在启动或识别中，然后重试。` };
    }
    if (!response.ok) {
      const status = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
      return { ready: false, problem: `本机 OCR 服务健康检查失败（${status}）。请查看服务窗口的日志，确认启动的是 PaddleOCR-VL 本机服务。` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const body = asRecord(parsed);
    if (!body || body.ok !== true || body.ready !== true) {
      return { ready: false, problem: `${origin} 有响应，但不是已就绪的 PaddleOCR-VL 本机服务。请核对设置里的端口，或关闭占用该端口的其它程序。` };
    }
    return {
      ready: true,
      version: typeof body.version === "string" ? body.version : undefined,
      engine: typeof body.engine === "string" ? body.engine : undefined,
      gpu: typeof body.gpu === "string" ? body.gpu : undefined,
    };
  } catch (error) {
    if (signal.aborted) throw error;
    if (timeoutController.signal.aborted || isAbortError(error) || isTimeoutError(error)) {
      return { ready: false, problem: `本机 OCR 服务连接检测超时（${origin}）。请确认服务窗口没有卡在启动或识别中，然后重试。` };
    }
    return {
      ready: false,
      problem: `无法连接本机 OCR 服务（${origin}）：服务未启动、已退出，或端口与设置不一致（${clip(networkReason(error), 180)}）。`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Raw PNG → PaddleOCR-VL 本机服务；逐页串行，共享约 115 秒预算。 */
export async function recognizeLocalImages(
  images: readonly OCRImage[],
  config: LocalOcrConfig,
  options: LocalRecognizeOptions
): Promise<OCRResult[]> {
  const endpoint = buildOcrEndpoint(config.serviceUrl);
  if (config.authToken !== undefined && !AUTH_TOKEN_PATTERN.test(config.authToken)) throw new LocalOcrError("本机 OCR 临时访问令牌无效，请重新发起识别。" );
  const budgetMs = options.budgetMs ?? LOCAL_OCR_BUDGET_MS;
  const { signal, fetchImpl } = options;
  const deadline = Date.now() + budgetMs;
  const results: OCRResult[] = [];
  for (let index = 0; index < images.length; index += 1) {
    throwIfAborted(signal);
    const pageNumber = index + 1;
    const total = images.length;
    const remainingBudget = deadline - Date.now();
    if (remainingBudget <= 0) throw totalTimeoutError(budgetMs, pageNumber, total);
    const pageBudgetMs = Math.max(1, Math.floor(remainingBudget / (total - index)));
    const pageDeadline = Date.now() + pageBudgetMs;
    const http = await requestPage(images[index], endpoint, pageNumber, total, pageDeadline, pageBudgetMs, signal, fetchImpl, config.authToken);
    results.push(parseResponse(http, pageNumber, total));
  }
  throwIfAborted(signal);
  return results;
}

async function requestPage(
  image: OCRImage,
  endpoint: string,
  pageNumber: number,
  total: number,
  pageDeadline: number,
  pageBudgetMs: number,
  signal: AbortSignal,
  fetchImpl: FetchLike,
  authToken?: string
): Promise<HttpResult> {
  if (image.mimeType !== "image/png") {
    throw new LocalOcrError(`第 ${pageNumber} 页不是 PNG 图片，本机 OCR 提供方无法发送。`);
  }
  const bytes = image.data;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new LocalOcrError(`第 ${pageNumber} 页的图片数据无效。`);
  }
  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    throw new LocalOcrError(`第 ${pageNumber} 页的 PNG 超过 16 MiB，本机服务无法接收。`);
  }
  const remainingMs = pageDeadline - Date.now();
  if (remainingMs <= 0) throw pageTimeoutError(pageNumber, total, pageBudgetMs);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const timeoutController = new AbortController();
  const timer = setTimeout(() => {
    timeoutController.abort(new DOMException("Local OCR request timed out", "TimeoutError"));
  }, Math.max(1, Math.ceil(remainingMs)));
  const requestSignal = AbortSignal.any([signal, timeoutController.signal]);
  try {
    const headers: Record<string, string> = { "Content-Type": "image/png", Accept: "application/json", "Content-Length": String(copy.byteLength) };
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    const response = await fetchImpl(endpoint, {
      method: "POST",
      // Tau 的 context.fetch 通过 IPC 转发请求，显式长度可避免主机以 chunked 发送后被本机服务拒绝。
      headers,
      body: copy.buffer,
      signal: requestSignal,
    });
    const text = await response.text();
    if (signal.aborted) throw abortReason(signal);
    if (timeoutController.signal.aborted) throw pageTimeoutError(pageNumber, total, pageBudgetMs);
    return { ok: response.ok, status: response.status, statusText: response.statusText, text };
  } catch (error) {
    if (error instanceof LocalOcrTimeoutError) throw error;
    if (signal.aborted) throw error;
    if (timeoutController.signal.aborted || isAbortError(error) || isTimeoutError(error)) {
      throw pageTimeoutError(pageNumber, total, pageBudgetMs);
    }
    const origin = new URL(endpoint).origin;
    throw new LocalOcrError(
      `无法连接本机 PaddleOCR-VL 引擎（${origin}，第 ${pageNumber}/${total} 页）：引擎未就绪、已退出或通信中断（${clip(networkReason(error), 180)}）。` +
      "本次识别未完成，请稍后在 Tau 中重试；引擎由插件按需启动和回收。如持续失败，请查看插件设置里的引擎状态。"
    );
  } finally {
    clearTimeout(timer);
  }
}

function parseResponse(http: HttpResult, pageNumber: number, total: number): OCRResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(http.text);
  } catch {
    parsed = undefined;
  }
  const body = asRecord(parsed);
  if (!http.ok) {
    const detail = errorMessage(body);
    const status = `HTTP ${http.status}${http.statusText ? ` ${http.statusText}` : ""}`;
    throw new LocalOcrError(`本机 PaddleOCR-VL 服务返回错误（${status}）${detail ? `：${clip(detail, 240)}` : "。"}`);
  }
  if (!body) throw new LocalOcrError(`本机 PaddleOCR-VL 服务（第 ${pageNumber}/${total} 页）返回了无法解析的响应。`);
  if (body.ok !== true) {
    const detail = errorMessage(body);
    throw new LocalOcrError(`本机 PaddleOCR-VL 识别失败：${detail ? clip(detail, 240) : "服务返回了未知错误。"}`);
  }
  if (!Array.isArray(body.blocks)) {
    throw new LocalOcrError(`本机 PaddleOCR-VL 服务返回格式异常：缺少 blocks（第 ${pageNumber}/${total} 页）。`);
  }
  const blocks: OCRBlock[] = [];
  for (const raw of body.blocks) {
    const record = asRecord(raw);
    if (!record || typeof record.text !== "string") {
      throw new LocalOcrError(`本机 PaddleOCR-VL 服务返回格式异常：识别块无效（第 ${pageNumber}/${total} 页）。`);
    }
    if (!record.text.trim()) continue;
    const block: OCRBlock = { text: record.text };
    if (typeof record.confidence === "number" && Number.isFinite(record.confidence)) {
      block.confidence = Math.min(1, Math.max(0, record.confidence));
    }
    if (Array.isArray(record.polygon) && record.polygon.length >= 3) {
      const polygon: { x: number; y: number }[] = [];
      let valid = true;
      for (const point of record.polygon) {
        const pair = asRecord(point);
        if (!pair || typeof pair.x !== "number" || typeof pair.y !== "number" || !Number.isFinite(pair.x) || !Number.isFinite(pair.y)) {
          valid = false;
          break;
        }
        polygon.push({ x: Math.min(1, Math.max(0, pair.x)), y: Math.min(1, Math.max(0, pair.y)) });
      }
      if (valid) block.polygon = polygon;
    }
    blocks.push(block);
  }
  return { blocks };
}

function errorMessage(body: Record<string, unknown> | undefined): string | undefined {
  if (!body) return undefined;
  const error = asRecord(body.error);
  if (error && typeof error.message === "string" && error.message.trim()) return error.message.trim();
  if (typeof body.message === "string" && body.message.trim()) return body.message.trim();
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortReason(signal);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function networkReason(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    const code = cause && typeof cause === "object" && "code" in cause ? String((cause as { code?: unknown }).code ?? "") : "";
    if (cause instanceof Error && cause.message && cause.message !== error.message) return `${error.message || error.name}（${cause.message}）`;
    if (code) return `${error.message || error.name}（${code}）`;
    return error.message || error.name || "网络错误";
  }
  return "网络错误";
}

function clip(value: string, maxLength: number): string {
  const flat = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > maxLength ? `${flat.slice(0, maxLength)}…` : flat;
}

function formatSeconds(ms: number): string {
  const seconds = ms / 1000;
  if (seconds >= 10) return seconds.toFixed(0);
  if (seconds >= 1) return seconds.toFixed(1);
  return seconds.toFixed(2);
}

function pageTimeoutError(pageNumber: number, total: number, pageBudgetMs: number): LocalOcrTimeoutError {
  return new LocalOcrTimeoutError(
    `本机 PaddleOCR-VL 识别超时：第 ${pageNumber}/${total} 页在本页约 ${formatSeconds(pageBudgetMs)} 秒的预算内未返回。` +
    "可在 Tau 的「运行性能」选择更节能档位，让每批少发几页，或稍后重试。"
  );
}

function totalTimeoutError(budgetMs: number, pageNumber: number, total: number): LocalOcrTimeoutError {
  return new LocalOcrTimeoutError(
    `本机 PaddleOCR-VL 识别超时：本批页面未能在约 ${formatSeconds(budgetMs)} 秒的总预算内完成（停在第 ${pageNumber}/${total} 页）。` +
    "请在 Tau 的「运行性能」中选择更节能的档位后重试。"
  );
}
