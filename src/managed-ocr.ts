import type { OCRImage, OCRResult } from "@tau/plugins";
import { parseEngineLease, parseEngineStatus, type EngineLease, type EngineStatus } from "./engine-contract.ts";
import { recognizeLocalImages, type FetchLike } from "./local-ocr.ts";

export interface BackendCaller {
  call(method: string, input: null | { leaseId: string }, options?: { signal?: AbortSignal }): Promise<unknown>;
  getState?(): Promise<{ state: string }>;
}

export interface ManagedOcrInstance {
  recognize(images: readonly OCRImage[], options: { signal: AbortSignal }): Promise<OCRResult[]>;
  dispose(): Promise<void>;
}

export interface ManagedOcrOptions {
  pollIntervalMs?: number;
}

/** 官方后台单次调用上限 30 秒；启动和查询必须拆成短调用，慢启动由这个间隔轮询等待。 */
export const DEFAULT_ENGINE_POLL_MS = 300;

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function wait(signal: AbortSignal | undefined, ms: number): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
    const onAbort = () => { cleanup(); reject(abortReason(signal!)); };
    const timer = setTimeout(() => { cleanup(); resolve(); }, Math.max(1, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function backendBlocked(backend: BackendCaller): Promise<boolean> {
  if (!backend.getState) return false;
  try {
    return (await backend.getState()).state === "blocked";
  } catch {
    return false;
  }
}

async function waitForAuthorization(backend: BackendCaller, pollIntervalMs: number, signal?: AbortSignal): Promise<void> {
  for (;;) {
    await wait(signal, pollIntervalMs);
    if (!backend.getState) return;
    let state: string;
    try {
      state = (await backend.getState()).state;
    } catch {
      return;
    }
    if (state !== "blocked") return;
  }
}

/**
 * 通过多个短 RPC 等待一份租约：engine.start 只发起预热并立即返回，engine.acquire 只查询或发放租约。
 * 授权等待不受单次 OCR signal 影响：迟到才拿到的租约会由调用方归还，停用实例才用 lifetimeSignal 取消。
 */
export async function acquireManagedLease(backend: BackendCaller, options: { pollIntervalMs?: number; signal?: AbortSignal } = {}): Promise<EngineLease> {
  const { signal } = options;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_ENGINE_POLL_MS;
  for (;;) {
    if (signal?.aborted) throw abortReason(signal);
    let started: EngineStatus;
    try {
      started = parseEngineStatus(await backend.call("engine.start", null));
    } catch (error) {
      if (await backendBlocked(backend)) {
        await waitForAuthorization(backend, pollIntervalMs, signal);
        continue;
      }
      throw error;
    }
    if (started.phase === "failed") throw new Error(started.message ?? "本机 OCR 引擎启动失败。");
    for (;;) {
      if (signal?.aborted) throw abortReason(signal);
      if (started.phase === "stopped") break;
      if (started.phase === "starting") {
        await wait(signal, pollIntervalMs);
        if (signal?.aborted) throw abortReason(signal);
      }
      const observed: unknown = await backend.call("engine.acquire", null);
      const status = parseEngineStatus(observed);
      if (status.phase === "ready") return parseEngineLease(observed);
      if (status.phase === "failed") throw new Error(status.message ?? "本机 OCR 引擎启动失败。");
      started = status;
    }
  }
}

/** 每个 Tau 识别任务复用一份引擎租约；完成、取消或释放时归还，后台空闲后自动结束引擎。 */
export function createManagedOcrInstance(backend: BackendCaller, fetchImpl: FetchLike, options: ManagedOcrOptions = {}): ManagedOcrInstance {
  let lease: EngineLease | undefined;
  let releaseTask: Promise<void> | undefined;
  const lifetime = new AbortController();

  async function release(): Promise<void> {
    const current = lease;
    lease = undefined;
    if (!current) return releaseTask;
    releaseTask = Promise.resolve(backend.call("engine.release", { leaseId: current.leaseId })).then(() => undefined);
    return releaseTask;
  }

  return {
    async recognize(images, { signal }) {
      signal.throwIfAborted();
      if (!lease) {
        // 启动等待不随单次批取消：即使迟到或任务已取消，也要先拿到租约再归还，让引擎可按空闲规则回收。
        let acquired: EngineLease;
        try {
          acquired = await acquireManagedLease(backend, { pollIntervalMs: options.pollIntervalMs, signal: lifetime.signal });
        } catch (error) {
          if (signal.aborted) throw signal.reason ?? error;
          throw error;
        }
        lease = acquired;
        try {
          signal.throwIfAborted();
          if (lifetime.signal.aborted) throw abortReason(lifetime.signal);
        } catch (error) {
          await release().catch(() => undefined);
          throw error;
        }
      }
      if (!lease.endpoint) throw new Error("本机引擎已就绪，但没有返回回环地址。");
      if (lease.managed && !lease.authToken) throw new Error("托管引擎租约缺少临时访问令牌。");
      return recognizeLocalImages(images, { serviceUrl: lease.endpoint, authToken: lease.authToken }, { signal, fetchImpl });
    },
    async dispose() {
      if (!lifetime.signal.aborted) lifetime.abort(new DOMException("OCR instance disposed", "AbortError"));
      try {
        await release();
      } catch {
        /* 插件停用或 Tau 退出时后台可能已停止；租约到期也会自动回收。 */
      }
    },
  };
}
