/** 前端与 Tau 本机后台共享的引擎状态协议（只含 JSON 安全字段）。 */
export type EnginePhase = "stopped" | "starting" | "ready" | "failed";

export interface EngineStatus {
  phase: EnginePhase;
  /** true 表示由本插件通过 Tau 托管启动；false 表示显式启用的手动诊断服务。 */
  managed: boolean;
  endpoint?: string;
  version?: string;
  engine?: string;
  gpu?: string;
  message?: string;
}

export interface EngineLease extends EngineStatus {
  leaseId: string;
  /** 本次引擎启动的256位临时Bearer令牌；只在发放租约时返回，不进入状态、日志或持久化。 */
  authToken?: string;
}

const AUTH_TOKEN = /^[a-f0-9]{64}$/;

const LOOPBACK_ENDPOINT = /^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/;

export function parseEngineStatus(value: unknown): EngineStatus {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Tau 返回的本机引擎状态无效。");
  const raw = value as Record<string, unknown>;
  if (raw.phase !== "stopped" && raw.phase !== "starting" && raw.phase !== "ready" && raw.phase !== "failed") {
    throw new Error("Tau 返回了未知的本机引擎状态。");
  }
  if (typeof raw.managed !== "boolean") throw new Error("Tau 返回的本机引擎管理状态无效。");
  const status: EngineStatus = { phase: raw.phase, managed: raw.managed };
  for (const key of ["version", "engine", "gpu", "message"] as const) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== "string") throw new Error(`Tau 返回的本机引擎${key}字段无效。`);
      status[key] = (raw[key] as string).slice(0, 2000);
    }
  }
  if (raw.endpoint !== undefined) {
    if (typeof raw.endpoint !== "string" || !LOOPBACK_ENDPOINT.test(raw.endpoint)) {
      throw new Error("Tau 返回的本机引擎地址不是受允许的回环地址。");
    }
    status.endpoint = raw.endpoint;
  }
  if (status.phase === "ready" && !status.endpoint) throw new Error("本机引擎已就绪，但没有返回回环地址。");
  return status;
}

export function parseEngineLease(value: unknown): EngineLease {
  const status = parseEngineStatus(value);
  const raw = value as Record<string, unknown>;
  if (typeof raw.leaseId !== "string" || !/^[a-f0-9-]{8,64}$/i.test(raw.leaseId)) throw new Error("Tau 返回的本机引擎租约无效。");
  if (status.phase !== "ready") throw new Error("本机引擎尚未就绪，Tau 却返回了识别租约。");
  const lease: EngineLease = { ...status, leaseId: raw.leaseId };
  if (raw.authToken !== undefined) {
    if (typeof raw.authToken !== "string" || !AUTH_TOKEN.test(raw.authToken)) throw new Error("Tau 返回的本机引擎租约令牌无效。");
    lease.authToken = raw.authToken;
  } else if (status.managed) {
    throw new Error("托管引擎租约缺少本次启动的访问令牌。");
  }
  return lease;
}
