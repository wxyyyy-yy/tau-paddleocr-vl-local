import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import type { EngineLease, EngineStatus } from "./engine-contract";

const DEFAULT_ENDPOINT = "http://127.0.0.1:8765";
const DEFAULT_IDLE_GRACE_MS = 15_000;
// Cold reads of an independently copied runtime can take noticeably longer than
// a warm start. Keep a bounded fail-fast timeout, but leave headroom for a slow
// first GPU/model load instead of aborting a healthy boot just after 90 seconds.
export const DEFAULT_ENGINE_START_TIMEOUT_MS = 180_000;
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
  root: string;
  python: string;
  server: string;
  port: number;
  authToken: string;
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
  authToken: string;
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

const INSTALLED_NATIVE_WORKER = "C:\\ProgramData\\TauPaddleOCRVL\\bin\\tau-ocr-vl-worker.exe";
const FILE_DIGEST = /^[a-f0-9]{64}$/;

interface IntegrityFile {
  path: string;
  bytes: number;
  sha256: string;
}

function validIntegrityFile(value: unknown): value is IntegrityFile {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return typeof item.path === "string" && item.path.length > 0 && !path.isAbsolute(item.path) && !item.path.includes("\\") && !item.path.split("/").includes("..")
    && typeof item.bytes === "number" && Number.isSafeInteger(item.bytes) && item.bytes >= 0
    && typeof item.sha256 === "string" && FILE_DIGEST.test(item.sha256);
}

async function verifyFile(file: string, bytes: number, sha256: string): Promise<void> {
  let data: Buffer;
  try { data = await readFile(file); } catch { throw new Error(`缺少受信任的运行文件：${file}`); }
  if (data.byteLength !== bytes) throw new Error(`运行文件大小不匹配：${file}`);
  if (createHash("sha256").update(data).digest("hex") !== sha256) throw new Error(`运行文件 SHA-256 不匹配：${file}`);
}

/** 生产登记 schema 2（旧）与 schema 3（全量清单）：固定原生 supervisor 路径，登记摘要必须绑定实际完整性清单。 */
export async function verifyNativeRegistry(value: unknown, installedWorker = INSTALLED_NATIVE_WORKER): Promise<string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("原生运行时登记不是对象");
  const raw = value as Record<string, unknown>;
  if ((raw.schema !== 2 && raw.schema !== 3) || typeof raw.version !== "string" || !/^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/.test(raw.version) || typeof raw.root !== "string" || !path.isAbsolute(raw.root)) throw new Error("原生运行时登记 schema、版本或根目录无效");
  const root = path.resolve(raw.root);
  if (!usableRuntime(root)) throw new Error("登记的运行时目录缺少 Python 或服务脚本");
  let manifestBytes: Buffer;
  try { manifestBytes = await readFile(path.join(root, "runtime-integrity.json")); } catch { throw new Error("运行时缺少 runtime-integrity.json"); }
  let manifest: Record<string, unknown>;
  try { manifest = JSON.parse(manifestBytes.toString("utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>; } catch { throw new Error("运行时完整性清单不是有效 JSON"); }
  if (raw.schema === 2) {
    if (!Array.isArray(raw.files) || raw.files.length === 0 || raw.files.length > 256 || !raw.files.every(validIntegrityFile)) throw new Error("原生运行时登记的文件哈希清单无效");
    if (manifest.schema !== 2 || manifest.version !== raw.version || !Array.isArray(manifest.files) || JSON.stringify(manifest.files) !== JSON.stringify(raw.files)) throw new Error("运行时完整性清单与安装登记不一致");
    for (const item of raw.files as IntegrityFile[]) await verifyFile(path.join(root, ...item.path.split("/")), item.bytes, item.sha256);
  } else {
    // schema 3 登记保持紧凑，只绑定完整清单的 SHA-256；此处不解析/重算数万个运行时文件。
    // 被登记的 supervisor 先校验本清单再完整重算每个文件哈希，通过后才允许拉起 Python。
    if (typeof raw.manifestSha256 !== "string" || !FILE_DIGEST.test(raw.manifestSha256)) throw new Error("原生运行时登记缺少完整性清单摘要");
    if (createHash("sha256").update(manifestBytes).digest("hex") !== raw.manifestSha256) throw new Error("运行时完整性清单摘要与安装登记不一致");
    if (manifest.schema !== 3 || manifest.version !== raw.version || !Array.isArray(manifest.files) || manifest.files.length === 0 || manifest.files.length > 100000 || !manifest.files.every(validIntegrityFile)) throw new Error("运行时完整性清单内容无效");
    const seen = new Set<string>();
    for (const item of manifest.files as IntegrityFile[]) {
      const key = item.path.toLowerCase();
      if (seen.has(key)) throw new Error("运行时完整性清单包含重复路径");
      seen.add(key);
    }
  }
  const worker = raw.worker as Record<string, unknown> | undefined;
  if (!worker || worker.path !== installedWorker || typeof worker.bytes !== "number" || !Number.isSafeInteger(worker.bytes) || worker.bytes <= 0 || typeof worker.sha256 !== "string" || !FILE_DIGEST.test(worker.sha256)) throw new Error("原生 supervisor 登记路径或哈希格式无效");
  await verifyFile(installedWorker, worker.bytes, worker.sha256);
  return root;
}

/** 默认只采用原生安装器写入的 schema 2/3；旧的目录登记仅在显式开发覆盖下使用。 */
export async function resolveRuntimeRoot(env: Record<string, string | undefined> = process.env): Promise<string> {
  const allowDev = env.TAU_PADDLEOCR_VL_ALLOW_DEV_RUNTIME === "1";
  const candidates: string[] = [];
  if (allowDev && env.TAU_PADDLEOCR_VL_RUNTIME?.trim()) candidates.push(env.TAU_PADDLEOCR_VL_RUNTIME.trim());
  const registryPath = runtimeRegistryPath(env);
  try {
    const parsed = JSON.parse((await readFile(registryPath, "utf8")).replace(/^\uFEFF/, "")) as { schema?: unknown; root?: unknown };
    if (parsed.schema === 2 || parsed.schema === 3) return await verifyNativeRegistry(parsed);
    if (parsed.schema === 1 && allowDev && typeof parsed.root === "string" && parsed.root.trim()) candidates.push(parsed.root.trim());
    else if (!allowDev) throw new Error("登记仍是未加固的旧 schema，请安装原生运行时组件");
    else throw new Error("开发登记格式不正确");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      if (!allowDev) throw new Error(`本机运行时登记无法通过完整性校验（${registryPath}）：${errorText(error)}。请运行原生运行时安装器 repair。`);
      throw new Error(`本机运行时登记文件无法读取或格式无效（${registryPath}）。开发覆盖请重新运行兼容登记脚本。`);
    }
  }
  if (allowDev) candidates.push(path.join(localAppData(env), "TauPaddleOCRVL", "runtime"));
  for (const candidate of candidates) {
    const root = path.resolve(candidate);
    if (usableRuntime(root)) return root;
  }
  throw new Error("尚未找到通过完整性校验的本机 PaddleOCR-VL 原生运行时。请运行 tau-ocr-runtime install；旧的 setup-local-runtime.cmd 仅用于显式开发覆盖。");
}

/** 生成经校验的启动参数；原生 supervisor 由 Tau 托管，每次启动使用独立随机端口与256位令牌。 */
export function buildEngineLaunch(root: string, port: number, authToken: string = randomBytes(32).toString("hex")): EngineLaunch {
  if (!usableRuntime(root)) throw new Error("本机运行时目录缺少 .venv 或 local-service，请重新准备运行时。");
  if (/[\r\n\0]/.test(root)) throw new Error("本机运行时路径包含无效字符，请重新登记普通目录。");
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("本机引擎端口无效。");
  if (!/^[a-f0-9]{64}$/.test(authToken)) throw new Error("本机引擎临时访问令牌无效。");
  return { root, python: path.join(root, ".venv", "Scripts", "python.exe"), server: path.join(root, "local-service", "server.py"), port, authToken };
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
  // "Warm" is an explicit intent to stay ready for this Tau session. It survives
  // OCR lease release, unlike an on-demand start that is reclaimed after idle grace.
  private keepWarm = false;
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
    this.startTimeoutMs = options.startTimeoutMs ?? DEFAULT_ENGINE_START_TIMEOUT_MS;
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

  private async probe(endpoint: string, timeoutMs: number, authToken?: string): Promise<HealthInfo | undefined> {
    try {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (authToken) headers.Authorization = `Bearer ${authToken}`;
      const response = await this.fetchImpl(`${endpoint}/health`, { method: "GET", headers, signal: AbortSignal.timeout(Math.max(20, timeoutMs)) });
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
    const status = this.beginStart(false);
    return this.startTask ?? status;
  }

  /**
   * Start in the background without waiting for readiness. Explicit warm starts
   * (Tau app-ready or the settings button) stay ready across OCR leases; an
   * on-demand start from acquire() keeps the idle-reclaim behaviour.
   */
  beginStart(keepWarm = true): EngineStatus {
    if (this.disposed) throw new Error("本机 PaddleOCR-VL 插件正在停用，无法启动引擎。");
    if (keepWarm) this.keepWarm = true;
    if (this.phase === "ready" && this.endpoint) return this.status();
    if (!this.startTask) {
      this.startTask = this.startInternal().finally(() => { this.startTask = undefined; });
      // 预热在后台完成，失败通过 status.phase/message 观察，不能让调用方收到未处理的拒绝。
      void this.startTask.catch(() => undefined);
    }
    return this.status();
  }

  /** 只在已就绪时发放租约；启动或失败状态原样返回，绝不等待或隐式重启预热。 */
  acquireReady(): EngineLease | EngineStatus {
    if (this.disposed) throw new Error("本机 PaddleOCR-VL 插件正在停用，无法识别。");
    if (this.phase !== "ready" || !this.endpoint) return this.status();
    this.clearIdle();
    const leaseId = randomUUID();
    const timer = setTimeout(() => {
      if (!this.leases.delete(leaseId)) return;
      if (this.leases.size === 0 && this.phase === "ready" && !this.external && !this.keepWarm) this.scheduleIdle();
    }, this.leaseTtlMs);
    timer.unref?.();
    this.leases.set(leaseId, timer);
    const lease: EngineLease = { ...this.status(), endpoint: this.endpoint, leaseId };
    if (!this.external) {
      const launch = this.launch;
      if (!launch || launch.exited || !launch.authToken) throw new Error("托管引擎没有可用的临时访问令牌，请重新启动引擎。");
      lease.authToken = launch.authToken;
    }
    return lease;
  }

  private async startInternal(): Promise<EngineStatus> {
    this.clearIdle();
    this.phase = "starting";
    this.lastError = undefined;
    const epoch = ++this.epoch;
    // 旧的未认证手动服务只在显式开发覆盖下兼容；默认只采用带每任务令牌的原生托管链路。
    const existing = this.env.TAU_PADDLEOCR_VL_ALLOW_LEGACY === "1" ? await this.probe(DEFAULT_ENDPOINT, 1200) : undefined;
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
      launch = { id, controller, port, exited: false, authToken: engineLaunch.authToken, done };
      this.launch = launch;
      this.external = false;
      const running = this.options.runTool(engineLaunch, {
        timeoutMs: 0,
        signal: controller.signal,
        env: {
          TAU_PADDLEOCR_RUNTIME_ROOT: engineLaunch.root,
          TAU_PADDLEOCR_PORT: String(engineLaunch.port),
          TAU_OCR_AUTH_TOKEN: engineLaunch.authToken,
        },
      });
      void running.then(result => this.handleExit(id, result, undefined), error => this.handleExit(id, undefined, error)).finally(markDone);
      const endpoint = `http://127.0.0.1:${port}`;
      const deadline = Date.now() + this.startTimeoutMs;
      while (Date.now() < deadline) {
        if (epoch !== this.epoch || this.disposed) throw new Error("本机引擎启动已取消。");
        if (launch.exited || this.launch !== launch) throw new Error(this.lastError ?? "本机引擎在启动期间退出。");
        const info = await this.probe(endpoint, Math.min(1500, Math.max(100, deadline - Date.now())), launch.authToken);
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
        this.keepWarm = false;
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
    this.keepWarm = false;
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
    const lease = this.acquireReady();
    if (!("leaseId" in lease)) throw new Error(this.lastError ?? "本机引擎尚未就绪。");
    return lease;
  }

  async release(leaseId: string): Promise<EngineStatus> {
    const timer = this.leases.get(leaseId);
    if (timer) clearTimeout(timer);
    this.leases.delete(leaseId);
    if (this.leases.size === 0 && this.phase === "ready" && !this.external && !this.keepWarm) this.scheduleIdle();
    return this.status();
  }

  private scheduleIdle(): void {
    this.clearIdle();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.leases.size === 0 && !this.keepWarm) void this.stopInternal();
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
    this.keepWarm = false;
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
