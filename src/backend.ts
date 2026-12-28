import { defineBackend, type JsonValue } from "@tau/plugins/backend";
import type { EngineLease, EngineStatus } from "./engine-contract";
import { EngineManager } from "./engine-manager";

const nullInput = {
  parse(value: unknown): null {
    if (value !== null) throw new Error("此方法不接受参数。");
    return null;
  },
};

const releaseInput = {
  parse(value: unknown): { leaseId: string } {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("识别租约参数无效。");
    const leaseId = (value as { leaseId?: unknown }).leaseId;
    if (typeof leaseId !== "string" || !/^[a-f0-9-]{8,64}$/i.test(leaseId)) throw new Error("识别租约编号无效。");
    return { leaseId };
  },
};

const objectOutput = {
  parse(value: unknown): JsonValue {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("本机引擎返回值必须是对象。");
    JSON.stringify(value);
    return value as JsonValue;
  },
};

export default defineBackend({
  create() {
    return {
      activate(ctx) {
        const manager = new EngineManager({
          // 原生 supervisor 是唯一由 Tau Job 托管的进程；令牌经环境传入，不出现在命令行或日志。
          runTool: (_launch, options) => ctx.process.run("ocr-engine", [], options),
        });
        const statusOutput = (status: EngineStatus | EngineLease): JsonValue => status as unknown as JsonValue;
        ctx.rpc.register("engine.status", { input: nullInput, output: objectOutput }, () => statusOutput(manager.status()));
        // 官方后台单次调用上限 30 秒，冷启动可能更久；RPC 只负责发起和查询，就绪等待由界面短轮询。
        ctx.rpc.register("engine.start", { input: nullInput, output: objectOutput }, () => statusOutput(manager.beginStart()));
        ctx.rpc.register("engine.acquire", { input: nullInput, output: objectOutput }, () => statusOutput(manager.acquireReady()));
        ctx.rpc.register("engine.release", { input: releaseInput, output: objectOutput }, async input => statusOutput(await manager.release(input.leaseId)));
        ctx.rpc.register("engine.stop", { input: nullInput, output: objectOutput }, async () => statusOutput(await manager.stop()));
        ctx.register({ dispose: () => manager.dispose() });
        // 官方 app-ready 生命周期：授权后自动预热，让第一次识别不必先去设置页点击。
        // beginStart 立即返回，失败通过 engine.status 的 phase/message 暴露；不阻塞后台激活。
        manager.beginStart();
      },
    };
  },
});
