import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import type { EngineLease, EngineStatus } from "./engine-contract";

const DEFAULT_ENDPOINT = "http://127.0.0.1:8765";
const DEFAULT_IDLE_GRACE_MS = 15_000;
const DEFAULT_START_TIMEOUT_MS = 90_000;
const DEFAULT_HEALTH_POLL_MS = 500;
const MAX_STDIO_TAIL = 500;

export interface ToolRunOptions {
  timeoutMs: number;
  signal: AbortSignal;
  env?: Record<string, string>;
}

export interface ToolRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface EngineLaunch {
  python: string;
  server: string;
  port: number;
}

export interface EngineManagerOptions {
  runTool(launch: EngineLaunch, options: ToolRunOptions): Promise<ToolRunResult>;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  findFreePort?: () => Promise<number>;
  idleGraceMs?: number;
  startTimeoutMs?: number;
  healthPollMs?: number;
  /** 防止 Tau 后台重启或回执丢失后留下永久租约。 */
  leaseTtlMs?: number;
}

interface HealthInfo {
  version?: string;
  engine?: string;
  gpu?: string;
}

interface Launch {
  id: number;
  controller: AbortController;
  port: number;
  exited: boolean;
  done: Promise<void>;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function clip(value: string, maxLength: number): string {
  const flat = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > maxLength ? `…${flat.slice(-maxLength)}` : flat;
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : typeof error === "string" ? error : "未知错误";
}

function localAppData(env: Record<string, string | undefined>): string {
  return env.LOCALAPPDATA || path.join(env.USERPROFILE || homedir(), "AppData", "Local");
}

export function runtimeRegistryPath(env: Record<string, string | undefined> = process.env): string {
  return path.join(localAppData(env), "TauPaddleOCRVL", "runtime.json");
}

function usableRuntime(root: string): boolean {
  return existsSync(path.join(root, ".venv", "Scripts", "python.exe")) && existsSync(path.join(root, "local-service", "server.py"));
}

/** 只接受由一次性安装脚本登记的运行时目录；不在插件包里硬编码机器路径。 */
export async function resolveRuntimeRoot(env: Record<string, string | undefined> = process.env): Promise<string> {
  const candidates: string[] = [];
  if (env.TAU_PADDLEOCR_VL_RUNTIME?.trim()) candidates.push(env.TAU_PADDLEOCR_VL_RUNTIME.trim());
  const registryPath = runtimeRegistryPath(env);
  try {
    const parsed = JSON.parse((await readFile(registryPath, "utf8")).replace(/^\uFEFF/, "")) as { schema?: unknown; root?: unknown };
    if (parsed.schema !== 1 || typeof parsed.root !== "string" || !parsed.root.trim()) throw new Error("格式不正确");
    candidates.push(parsed.root.trim());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`本机运行时登记文件无法读取（${registryPath}）。请重新运行 register-local-runtime.cmd。`);
    }
  }
  candidates.push(path.join(localAppData(env), "TauPaddleOCRVL", "runtime"));
  for (const candidate of candidates) {
    const root = path.resolve(candidate);
    if (usableRuntime(root)) return root;
  }
  throw new Error("尚未找到本机 PaddleOCR-VL 引擎。请先一次性准备运行时：已安装时运行 register-local-runtime.cmd，首次使用运行 setup-local-runtime.cmd；完成后重试。");
}

/** 生成经校验的启动参数；由 Tau 托管工具通过环境变量传给固定的 PowerShell 启动器，不拼接命令字符串。 */
export function buildEngineLaunch(root: string, port: number): EngineLaunch {
  if (!usableRuntime(root)) throw new Error("本机运行时目录缺少 .venv 或 local-service，请重新准备运行时。");
  if (/[\r\n\0]/.test(root)) throw new Error("本机运行时路径包含无效字符，请重新登记普通目录。");
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("本机引擎端口无效。");
  return { python: path.join(root, ".venv", "Scripts", "python.exe"), server: path.join(root, "local-service", "server.py"), port };
}

async function ephemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") { server.close(); reject(new Error("无法分配本机回环端口。")); return; }
      const port = address.port;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

export class EngineManager {
  private phase: EngineStatus["phase"] = "stopped";
  private endpoint?: string;
  private info: HealthInfo = {};
  private lastError?: string;
  private external = false;
  private launch?: Launch;
  private startTask?: Promise<EngineStatus>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private readonly leases = new Map<string, ReturnType<typeof setTimeout>>();
  private generation = 0;
  private epoch = 0;
  private disposed = false;
  private readonly fetchImpl: typeof fetch;
  private readonly idleGraceMs: number;
  private readonly startTimeoutMs: number;
  private readonly healthPollMs: number;
  private readonly leaseTtlMs: number;

  private readonly options: EngineManagerOptions;

  constructor(options: EngineManagerOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.idleGraceMs = options.idleGraceMs ?? DEFAULT_IDLE_GRACE_MS;
    this.startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    this.healthPollMs = options.healthPollMs ?? DEFAULT_HEALTH_POLL_MS;
    this.leaseTtlMs = options.leaseTtlMs ?? 15 * 60_000;
  }

  private get env(): Record<string, string | undefined> {
    return this.options.env ?? process.env;
  }

  status(): EngineStatus {
    const base: EngineStatus = { phase: this.phase, managed: !this.external };
    if (this.endpoint) base.endpoint = this.endpoint;
    if (this.phase === "ready") {
      if (this.info.version) base.version = this.info.version;
      if (this.info.engine) base.engine = this.info.engine;
      if (this.info.gpu) base.gpu = this.info.gpu;
    }
    if (this.lastError && (this.phase === "failed" || this.phase === "starting")) base.message = this.lastError;
    return base;
  }

  private async probe(endpoint: string, timeoutMs: number): Promise<HealthInfo | undefined> {
    try {
      const response = await this.fetchImpl(`${endpoint}/health`, { method: "GET", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(Math.max(20, timeoutMs)) });
      if (!response.ok) return undefined;
      const body = await response.json() as Record<string, unknown>;
      if (!body || body.ok !== true || body.ready !== true || body.service !== "tau-paddleocr-vl-local") return undefined;
      const info: HealthInfo = {};
      for (const key of ["version", "engine", "gpu"] as const) {
        if (typeof body[key] === "string") info[key] = body[key];
      }
      return info;
    } catch {
      return undefined;
    }
  }

  async start(): Promise<EngineStatus> {
    if (this.disposed) throw new Error("本机 PaddleOCR-VL 插件正在停用，无法启动引擎。");
    if (this.phase === "ready" && this.endpoint) return this.status();
    if (this.startTask) return this.startTask;
    this.startTask = this.startInternal().finally(() => { this.startTask = undefined; });
    return this.startTask;
  }

  private async startInternal(): Promise<EngineStatus> {
    this.clearIdle();
    this.phase = "starting";
    this.lastError = undefined;
    const epoch = ++this.epoch;
    const existing = await this.probe(DEFAULT_ENDPOINT, 1200);
    if (epoch !== this.epoch || this.disposed) throw new Error("本机引擎启动已取消。");
    if (existing) {
      this.external = true;
      this.endpoint = DEFAULT_ENDPOINT;
      this.info = existing;
      this.phase = "ready";
      return this.status();
    }
    let launch: Launch | undefined;
    try {
      const root = await resolveRuntimeRoot(this.env);
      if (epoch !== this.epoch || this.disposed) throw new Error("本机引擎启动已取消。");
      const port = await (this.options.findFreePort ?? ephemeralPort)();
      if (epoch !== this.epoch || this.disposed) throw new Error("本机引擎启动已取消。");
      const engineLaunch = buildEngineLaunch(root, port);
      const controller = new AbortController();
      const id = ++this.generation;
      let markDone!: () => void;
      const done = new Promise<void>(resolve => { markDone = resolve; });
      launch = { id, controller, port, exited: false, done };
      this.launch = launch;
      this.external = false;
      const running = this.options.runTool(engineLaunch, {
        timeoutMs: 0,
        signal: controller.signal,
        env: { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
      });
      void running.then(result => this.handleExit(id, result, undefined), error => this.handleExit(id, undefined, error)).finally(markDone);
      const endpoint = `http://127.0.0.1:${port}`;
      const deadline = Date.now() + this.startTimeoutMs;
      while (Date.now() < deadline) {
        if (epoch !== this.epoch || this.disposed) throw new Error("本机引擎启动已取消。");
        if (launch.exited || this.launch !== launch) throw new Error(this.lastError ?? "本机引擎在启动期间退出。");
        const info = await this.probe(endpoint, Math.min(1500, Math.max(100, deadline - Date.now())));
        if (epoch !== this.epoch || this.disposed) throw new Error("本机引擎启动已取消。");
        if (info) {
          this.endpoint = endpoint;
          this.info = info;
          this.phase = "ready";
          return this.status();
        }
        await sleep(this.healthPollMs);
      }
      throw new Error(`本机引擎在约 ${Math.round(this.startTimeoutMs / 1000)} 秒内没有就绪。请查看插件详情里的后台错误，或重新检测。`);
    } catch (error) {
      if (launch && this.launch === launch) {
        this.launch = undefined; launch.exited = true; launch.controller.abort();
      }
      if (epoch === this.epoch && !this.disposed) {
        this.phase = "failed";
        this.endpoint = undefined;
        this.info = {};
        this.lastError = `本机 OCR 引擎启动失败：${errorText(error)}`;
      }
      throw new Error(epoch !== this.epoch || this.disposed ? "本机引擎启动已取消。" : this.lastError!);
    }
  }

  private handleExit(id: number, result: ToolRunResult | undefined, error: unknown): void {
    const launch = this.launch;
    if (!launch || launch.id !== id) return;
    launch.exited = true;
    this.launch = undefined;
    this.endpoint = undefined;
    this.info = {};
    if (this.disposed) return;
    const detail = result ? clip(result.stderr || result.stdout || "", MAX_STDIO_TAIL) : "";
    const what = result ? `本机 OCR 引擎意外退出（退出码 ${result.exitCode}）` : `本机 OCR 引擎运行中断（${errorText(error)}）`;
    this.lastError = detail ? `${what}：${detail}` : `${what}。`;
    this.phase = "failed";
  }

  async acquire(): Promise<EngineLease> {
    if (this.disposed) throw new Error("本机 PaddleOCR-VL 插件正在停用，无法识别。");
    await this.start();
    if (!this.endpoint || this.phase !== "ready") throw new Error(this.lastError ?? "本机引擎尚未就绪。");
    this.clearIdle();
    const leaseId = randomUUID();
    const timer = setTimeout(() => {
      if (!this.leases.delete(leaseId)) return;
      if (this.leases.size === 0 && this.phase === "ready" && !this.external) this.scheduleIdle();
    }, this.leaseTtlMs);
    timer.unref?.();
    this.leases.set(leaseId, timer);
    return { ...this.status(), endpoint: this.endpoint, leaseId };
  }

  async release(leaseId: string): Promise<EngineStatus> {
    const timer = this.leases.get(leaseId);
    if (timer) clearTimeout(timer);
    this.leases.delete(leaseId);
    if (this.leases.size === 0 && this.phase === "ready" && !this.external) this.scheduleIdle();
    return this.status();
  }

  private scheduleIdle(): void {
    this.clearIdle();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.leases.size === 0) void this.stopInternal();
    }, this.idleGraceMs);
    this.idleTimer.unref?.();
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  async stop(): Promise<EngineStatus> {
    return this.stopInternal();
  }

  private async stopInternal(): Promise<EngineStatus> {
    this.clearIdle();
    for (const timer of this.leases.values()) clearTimeout(timer);
    this.leases.clear();
    this.epoch += 1;
    const launch = this.launch;
    this.launch = undefined;
    this.endpoint = undefined;
    this.info = {};
    this.external = false;
    this.lastError = undefined;
    this.phase = "stopped";
    if (launch) {
      launch.exited = true;
      launch.controller.abort();
      await Promise.race([launch.done, sleep(1500)]);
    }
    return this.status();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.stopInternal();
  }
}
