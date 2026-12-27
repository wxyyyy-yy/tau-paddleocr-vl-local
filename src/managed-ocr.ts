import type { OCRImage, OCRResult } from "@tau/plugins";
import { parseEngineLease, type EngineLease } from "./engine-contract.ts";
import { recognizeLocalImages, type FetchLike } from "./local-ocr.ts";

export interface BackendCaller {
  call(method: string, input: null | { leaseId: string }, options?: { signal?: AbortSignal }): Promise<unknown>;
}

export interface ManagedOcrInstance {
  recognize(images: readonly OCRImage[], options: { signal: AbortSignal }): Promise<OCRResult[]>;
  dispose(): Promise<void>;
}

/** 每个 Tau 识别任务复用一份引擎租约；完成、取消或释放时归还，后台空闲后自动结束引擎。 */
export function createManagedOcrInstance(backend: BackendCaller, fetchImpl: FetchLike): ManagedOcrInstance {
  let lease: EngineLease | undefined;
  let releaseTask: Promise<void> | undefined;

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
        // 启动请求不随单次批取消：即使迟到的回执被丢弃，也要在下面归还可能已拿到的租约。
        let acquired: unknown;
        try {
          acquired = await backend.call("engine.acquire", null);
        } catch (error) {
          if (signal.aborted) throw signal.reason ?? error;
          throw error;
        }
        lease = parseEngineLease(acquired);
        try {
          signal.throwIfAborted();
        } catch (error) {
          await release().catch(() => undefined);
          throw error;
        }
      }
      if (!lease.endpoint) throw new Error("本机引擎已就绪，但没有返回回环地址。");
      return recognizeLocalImages(images, { serviceUrl: lease.endpoint }, { signal, fetchImpl });
    },
    async dispose() {
      try {
        await release();
      } catch {
        /* 插件停用或 Tau 退出时后台可能已停止；租约到期也会自动回收。 */
      }
    },
  };
}
