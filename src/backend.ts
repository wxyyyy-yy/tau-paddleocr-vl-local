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
          runTool: (launch, options) => ctx.process.run("ocr-engine", [], {
            ...options,
            env: {
              ...options.env,
              TAU_PADDLEOCR_PYTHON: launch.python,
              TAU_PADDLEOCR_SERVER: launch.server,
              TAU_PADDLEOCR_PORT: String(launch.port),
            },
          }),
        });
        const statusOutput = (status: EngineStatus | EngineLease): JsonValue => status as unknown as JsonValue;
        ctx.rpc.register("engine.status", { input: nullInput, output: objectOutput }, () => statusOutput(manager.status()));
        ctx.rpc.register("engine.start", { input: nullInput, output: objectOutput }, async () => statusOutput(await manager.start()));
        ctx.rpc.register("engine.acquire", { input: nullInput, output: objectOutput }, async () => statusOutput(await manager.acquire()));
        ctx.rpc.register("engine.release", { input: releaseInput, output: objectOutput }, async input => statusOutput(await manager.release(input.leaseId)));
        ctx.rpc.register("engine.stop", { input: nullInput, output: objectOutput }, async () => statusOutput(await manager.stop()));
        ctx.register({ dispose: () => manager.dispose() });
      },
    };
  },
});
