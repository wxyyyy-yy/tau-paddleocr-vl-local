# 实现、安全边界与实测证据（开发者）

> 本文件面向维护者和审核者，不属于插件中心用户的默认使用说明。用户版见项目根目录 `README.md`。证据中的绝对机器路径、临时源码和日志均在交付 ZIP 之外。

## 已验证的架构

- 识别模型：官方 `PaddlePaddle/PaddleOCR-VL-1.8-GGUF` 的 `PaddleOCR-VL-1.8-GGUF.gguf`（语言 935,768,736 字节，SHA-256 `01583c92c074f87c87b6b79f40097848fdc79c752eb312dd77dfed4af61414ac`）与 `PaddleOCR-VL-1.8-GGUF-mmproj.gguf`（视觉投影器 881,770,560 字节，SHA-256 `7562bdda11508e21e988791409a01b2e65a7e7dd97d8ecd5baec475ec76ab567`），官方仓库提交 `160d75aebaf1c56c6bd3b8b195e14d2a2b9b52a2`，Apache-2.0。下载自 hf-mirror，逐字节 SHA-256 与官方 LFS OID 一致。
- Vulkan 运行时：官方 llama.cpp `b13712`（`0376b39f9`）Windows x64 Vulkan zip，31,192,005 字节，SHA-256 `af10159ab94a14ed420f0b47107d6e912bf9385e6729e8991a0d27692c9e865b`，解压在 `vendor/llama-b13712-vulkan/`。
- 官方流水线依赖：项目私有 `.venv`（Python 3.12），`paddleocr==3.8.0`、`paddlex==3.8.0`、`paddlepaddle==3.3.1`（CPU）等，锁定见 `local-service/requirements.lock.txt`。运行缓存重定向到项目内 `models/paddlex` 与 `models/paddle-home`，HTTP 服务只监听 `127.0.0.1`，llama-server 只监听随机回环端口。
- 混合后端：0.9B 识别 VLM 在 Vulkan GPU；PP-DocLayoutV4 版式模型及 Python 调度在 CPU。不是官方 NVIDIA CUDA/vLLM 部署，不是全 GPU 流水线。

## 模型身份与官方来源（2026-12-26 核对）

PaddleOCR GitHub 最新 release 为 v3.8.0（2026-12-03），PaddleOCR-VL-1.8 是默认文档解析产线。官方标准 Docker/NVIDIA/vLLM 文档不是 AMD Windows 路线；官方 `PaddlePaddle/PaddleOCR-VL-1.8-GGUF` 仓库提供了由上游权重转换的 BF16 GGUF，模型卡明确用 llama.cpp 加载并给出 `--vl_rec_backend llama-cpp-server`。本实现用它支持 Windows Vulkan 的预编译 llama.cpp 后端；CPU 版 PaddleOCR 仅做官方布局和接入。第三方插件，不是 Tau、百度或 llama.cpp 官方产品。

## 本机运行时实测（Radeon 780M / 驱动 32.0.32031.5009）

- `llama-bench.exe --list-devices`：`Vulkan0: AMD Radeon 780M Graphics (16286 MiB, 15472 MiB free)`。
- 加载日志有 `using device Vulkan0 (AMD Radeon 780M Graphics)`、`offloaded 19/19 layers to GPU`、`mtmd_context: Vulkan0 compute buffer size = 165.16 MiB`。启动时先由独立 verbose 实例核对加载，终止它，再起同一 `--device Vulkan0 --n-gpu-layers 99` 的安静实例服务请求；verbose 实例绝不接收图片或请求。
- 直接 `/v1/chat/completions` 对合成页：HTTP 200，754 prompt token、88 output token；prompt eval 14.72 秒、生成 1.65 秒（约 51.2 / 52.9 token/s），含正确 LaTeX。这是同一张合成页的单例记录，不是基准。
- 官方 `paddleocr doc_parser --pipeline_version v1.8 --vl_rec_backend llama-cpp-server --device cpu` 对合成页退出码 0，返回 6 个区域，CLI `Processed item 0 in 11296.7 ms`，生成 Markdown/JSON/DOCX/布局图。
- `start-local-ocr.cmd --port 8770` 就绪约 30 秒；`tests/live-local.mjs` 经离线插件客户端逻辑直连本机服务，退出 0，输出 `LIVE_PADDLE_VL_VULKAN_OK`，一次约 12.0 秒、6 个块，含 `已知公式： $ a^2 + b^2 = c^2 $`。这条是本地模块级 live 测试，下面另列真实 Tau 客户端记录。
- `check-local-runtime.cmd` 只读检查退出 0：Python 版本、两个 GGUF 哈希、`Vulkan0` Radeon 780M、PP-DocLayoutV4 缓存文件均 OK；未启动服务时端口仅 INFO。`server.py --prepare-only` 退出 0，结束后无残留 llama 进程。`bootstrap.py install` 在当前已安装环境幂等重跑退出 0；**从空目录首次联网下载安装的整段流程仍未在本机重跑**。

## Tau 客户端实测（2026-12-26，官方源码开发版）

### 验收运行时与隔离范围

- 用户授权后，通过微软签名引导程序 `vs_BuildTools.exe`（4,472,384 字节，FileVersion 17.14.38010.16，Authenticode Valid / Microsoft Corporation）以管理员权限真实安装 Visual Studio Build Tools 2022 到 `C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools`，工作负载 `Microsoft.VisualStudio.Workload.VCTools`（含推荐组件）。核验 `VC\Tools\MSVC\14.44.35207\bin\Hostx64\x64\cl.exe`、其它 Host 工具和 `vcvars64.bat` 存在。这是系统级保留安装，不是项目内替身。
- 官方源码 `https://github.com/LastKnightCoder/tau.git` master 提交 `f0541da7a1882c1b191b708b04b2680b8f769d4e`，桌面 package 版本 **0.78.4**，临时检出在 `tau-dev-src/`；未修改上游 tracked 源码。`better-sqlite3@13.2.0` 与桌面 SQLite replication binding 编译/probe 成功，Electron **43.1.1** 与数据库 schema bundles 就绪。过滤安装后根级可选 postinstall 检查曾以退出 1 报告缺根 `better-sqlite3`，未阻止桌面构建与运行。
- 验收使用独立 scratch `tau-dev-profile/` 的 `TAU_HOME_DIR`/`APPDATA`/`LOCALAPPDATA`/`TEMP`/Chromium profile；通过 Tau 首次引导由用户侧界面创建专用库 `插件验收专用库`。未改正式安装 `D:\Tau\Tau.exe`，未读取或写入用户正式资料库；宿主自带的 `PaddleOCR 1.0.0` 保持启用、未动。**这是官方源码开发版（支持显式本地 ZIP），不是插件中心审核渠道或正式发布实例。**

### 0.1.0 安装、设置与真实调用暴露的缺陷

- 经官方插件页「更多插件操作 → 从 ZIP 安装…」和原生文件选择器安装初版 ZIP，宿主日志 `[plugin-package] Verified package`，解包文件与 integrity 一致；手动启用后插件列表显示已启用，详情页真实渲染两个设置字段、提示和隐私说明。
- 设置草稿改为 `http://127.0.0.1:8766` 后出现「1 项修改未保存」，点「还原」丢弃成功；再改 8766 点「保存」出现「已保存。之后发起的本机识别会使用这个回环地址。」。完全退出再启动后站点/插件仍启用，地址恢复为 8766；随后在界面改回并使用默认 8765。
- 在 Tau「设置 → 文字识别 → 识别引擎」选中我们登记的 `PaddleOCR-VL-1.8 · 本机核显 · 本地`，`localStorage["tau:ocr:v1"]` 的 provider 为 `cgc.tau-paddleocr-vl-local`。
- 通过 Notebook「上传文件」导入自建单页扫描 PDF（`tau-client-synthetic-scan.pdf`，38,742 字节，由 `tests/fixtures/synthetic-page.png` 1100×520 生成，只有英文/中文印刷体和一行公式，无真实用户资料）。Tau 日志进入 `[MarkItDown]` 与 OCR 路径，但 **初版真实调用失败：`HTTP 411 Length Required：缺少有效的 Content-Length`**。这是只做本地 live 测试没有发现的宿主适配缺陷。
- 根因（读官方源码与实测服务日志）：Tau `desktopFetch`/`createBridgeFetch` 把 `Uint8Array`/ArrayBuffer 请求体经 IPC 分块送到主进程 `FetchServer`，主进程以 `ReadableStream` 作为 Node fetch body；自动 HTTP  framing 变成 chunked，没有 Content-Length。`local-service/server.py` 有意只接受有限的固定 Content-Length，拒绝 chunked，避免无界读取。
- 修复在插件可控层 `src/local-ocr.ts`：对原始 PNG 请求显式发送 `"Content-Length": String(copy.byteLength)`，保留固定长度服务端校验；既有传输测试增加长度断言（仍 19 项测试）。未修改 Tau 或服务端安全边界。由于宿主更新通道拒绝同版本覆盖（报「更新版本必须高于当前版本」），版本升至 **0.1.1**，manifest/package 同步并记录 CHANGELOG。

### 0.1.1 修复后在 Tau 内的实测结果

- 在隔离 Tau 用 ZIP 更新到 0.1.1 成功，插件详情和列表显示 0.1.1、已启用。启动匹配已保存地址的本机服务（只绑回环，Vulkan 检查与 PP-DocLayoutV4 就绪）；点击失败资料详情中的「重试」。
- 服务端日志：`[paddleocr-vl-local] 14:30:28 "POST /ocr HTTP/1.1" 200 -`。Tau 宿主同一轮日志：`14:30:17.838 [MarkItDown]` 进入转换，`14:30:28.615 Conversion result: { success: true, hasContent: true, title: 'OXR API 连接测试样例' }`，随后 `Saved markdown for resource 1`、`Indexed resource 1`、`Completed task for resource 1`（1 chunk）。从宿主开始转换到成功约 **10.8 秒**，服务先前已预热；是从点击到轮询看到结果的单例端到端记录，不作吞吐/加速结论。
- 从测试资料库读回 Tau 生成的内部 Markdown，255 字节，正文为 `OXR API 连接测试样例`、`Synthetic probe page - no personal data.`、`已知公式： $ a^{2} + b^{2} = c^{2} $`、`Number: 2026-12-26-001 Tau OCR provider check`、`第二行：仅用于验证上传、返回结构与时延。`、`END OF PROBE`，带 `<!--tau-pdf-pages:1=1-->`。证据副本：`oxr-research/ocr-from-tau-stored.md`。Tau 的 OCR 通道消费纯文本块，不保留原富 Markdown 排版；公式以行内文本保留。
- 在 Tau Notebook 的「跨资料检索」精确输入 OCR 文本独有的 `Tau OCR provider check`，界面显示命中 **1 处 · 覆盖 1 份资料**、来源 `tau-client-synthetic-scan.pdf`、第 `L4` 行 `Number: 2026-12-26-001 Tau OCR provider check`。原扫描 PDF 是纯图像，这证明 Tau 界面检索的是本机插件实际返回并入库的文本；失败徽标在成功后消失。资源预览区显示原扫描页图像，原文/OCR 文本不是并排独立面板；文本是通过持久化读取和搜索命中核实的。
- 生命周期与持久化：更新后重启整个隔离 Electron 进程（14:37:43 起），插件列表恢复 0.1.1 已启用，OCR 设置仍选中我们的引擎名，provider id 保留。点停用后插件列表显示已停用（按钮变「启用…」），进入 OCR 设置显示 **「引擎不可用」**，没有静默回退到内置 PaddleOCR；点「启用」后设置自动恢复 `PaddleOCR-VL-1.8 · 本机核显 · 本地`，未重新手选。停用期间没有发起 OCR，也不声称内置引擎不可用。
- 证据位于 `oxr-research/tau-ocr-host-success.log`、`tau-ocr-service-request.log`、`client-ocr-acceptance-evidence.json`、`tau-after-restart-installed.png`、`tau-disabled-ocr-unavailable.png`、`tau-reenabled-ocr-selected.png`、`tau-ocr-success-wide.png`；`tau-dev-src/`、`tau-dev-profile/` 是临时验收材料，不属于交付或安装包。

## 最终构建与交付边界

- 离线测试 `node --test tests/local-ocr.test.mjs`：**19/19 通过**；`pnpm run build` 的类型检查 `tsc --noEmit`、格式 4 打包通过。
- 最终交付候选：`dist/cgc.tau-paddleocr-vl-local-0.1.1.zip`，**12,636 字节**，SHA-256 `fc7672ebf78546fc0e061c108486b6d4e361502ef90c189df041efbf7e001ef2`；仅含 README、CHANGELOG、LICENSE、main.js、main.css、manifest.json，无脚本/模型/机器路径。main.js SHA-256 `38899517409b1cf2609ad805a19d47e123c113e05ee9e4ab8295cdc37a0064de`，main.css `0cbe5a55fa6696d81b1ed2b77325e627c386dc3ae72e06dfea6dc4f51bf423c3`，manifest.json `ee8d0d202546c37f1c9bf4cbc9f704fb048cd2dfdeddf36d493d800c2611a74e`；manifest.integrity 与实载字节一致。初版 0.1.0 ZIP（12,273 字节，SHA-256 `6c0126b4e0308ca321d5a01304617efdeed189d17dd665657110423998173283`）在真实宿主失败，已移出 dist 并作废，不应上传。
- 验收时 Tau 安装的 0.1.1 归档为 12,582 字节 / SHA-256 `f2fb1e9991f0f1725dad6629411ab668cfb2aa5e4f80348b14d263e748e63d93`。实测后只修订了 README 的版本文件名与验收口径并重建；最终 ZIP 的 `main.js`、`main.css`、`manifest.json`、`CHANGELOG.md`、LICENSE 与实测安装副本逐字节相同，仅 README 字节和归档哈希不同。最终归档未再次走更新（同版本会被拒）；验证结论绑定到上述相同可执行字节。
- 实测记录中的本机服务当时自报运行时版本 `0.1.0`（与初版插件号相同）；验收后仅把 `local-service/server.py` 的两处自报版本字符串同步为 `0.1.1`，HTTP/OCR 行为未改，该运行时文件不进插件 ZIP、也不会由插件中心分发。
- **官方渠道状态（2026-12-26T09:12Z 记录）**：用户明确授权上传后，在官方 `https://plugins.taunote.app/submissions/new` 通过原生文件选择器上传最终 0.1.1 ZIP；门户使用用户已有的 GitHub 登录会话（GitHub 实际账号 `wxyyyy-yy`），创建了**草稿** `060a9019-b18b-4e11-a46b-7adea72e5cb0`（`/submissions/060a9019-b18b-4e11-a46b-7adea72e5cb0`）。页面识别名 `PaddleOCR-VL-1.8 本机解析`、`v0.1.1`、插件 ID、分类/关键词、README 和更新说明，状态「草稿」、包校验「静态校验通过」。后续源码公开与门户审核状态以仓库提交及门户回执为准；不得把草稿或待审写成已上架。
- **源码仓库（2026-12-26 记录）**：用户另行明确授权创建公开 GitHub 仓库并推送后，源码已推送到 <https://github.com/wxyyyy-yy/tau-paddleocr-vl-local> 的 `master`。初始发布提交为 `09aad694a60d441fe13d28551d8a3aa7bc09595f`，GitHub API 复核仓库为 `public`、远端该提交与本地一致；不含模型权重、虚拟环境、运行时二进制或 `dist/`（均由 `.gitignore` 排除）。本次首版走门户手工上传 ZIP；未推送版本 tag，以免在首次绑定完成前触发发布工作流或重复提交。
- **其它尚未验证 / 上架缺口**：只验证一张英文/中文+行内公式的自建清晰合成页，不代表真实教材、表格、手写、歪斜、少数民族文字或准确率；没有与 CPU 或其它 OCR 的速度对照。空环境首次联网 bootstrap 未重跑；Tau 官方构建仅源码开发版验收，未跑完整上游发版检查/审核。不得把本文件或开发态截图冒充插件中心已上架。

## 0.1.2：官方 Tau 实机连接故障排查与连接自检

### 实际故障证据（2026-12-27）

- 用户反馈在官方 Tau 实际使用中 OCR 报错并附截图。官方稳定版进程为 `D:\Tau\Tau.exe` 0.79.1，用户数据目录 `C:\Users\cgc\AppData\Roaming\desktop`；`C:\Users\cgc\.editor\plugins\cgc.tau-paddleocr-vl-local\manifest.json` 为已安装的 **0.1.1**，main.js 哈希 `388995…064de` 与审核提交一致，插件已启用。
- `C:\Users\cgc\.editor\logs\session-2026-12-27_15-08-54-f723.log`：15:08:55 `[plugin-package] Verified package` 校验了本插件；15:09:54.283 开始首次导入资料，15:09:55.428 在 `converting` 阶段记录 `fetch failed`。首次失败距开始约 1.1 秒；其后重试在约 0.7–0.9 秒内失败并重试耗尽。错误原文为「PDF 第 10、15、17、18 页：无法连接本机 PaddleOCR-VL 服务（第 1/4 页）：fetch failed…」，即只有需要 OCR 的 4 页走了本机提供方，未进入模型识别阶段。
- 排查时 Windows 监听端口仅见 Tau 的 `127.0.0.1:24678`，没有 `8765`；完整进程查询无 `python.exe`/`llama-server.exe` 服务进程。项目 `logs/llama-server.log`、`logs/llama-startup-verified.log` 与旧启动日志均无本次实验时段的新写入，doctor 明确报告「本机服务目前未运行（http://127.0.0.1:8765）」。
- `check-local-runtime.cmd`（经项目 `.venv\Scripts\python.exe local-service\doctor.py`）退出 0：Windows x64、依赖、llama.cpp Vulkan 运行时、Radeon 780M、两个 GGUF 大小与官方 SHA-256、PP-DocLayoutV4 缓存全部 OK。随后以同一 `.venv` 启动服务，约 40 秒后真实 `GET /health` 返回 `ready:true`、`gpu_layers:19/19`；升级自报版本到 0.1.2 后重启，12:00:43Z 再次真实返回 `version:0.1.2, ready:true`。
- **定位结论：** 故障发生在建立连接之前；实验当时本机 8765 没有服务监听，运行时本身完整且能正常就绪。因此不是模型在识别中途崩溃，也不是插件把页面发到公网。没有直接证据判断服务是何时、因何停止，不推断用户操作。此前 0.1.1 的界面错误把 `fetch failed`、启动指南和「本项目」混在一起，且设置页不能先确认服务是否就绪，导致用户很难区分是服务未运行还是插件故障。

### 0.1.2 修复范围

- `src/local-ocr.ts` 新增 `probeLocalService`：仅以 `GET http://127.0.0.1:端口/health` 和一个短超时做只读连接自检；校验 `ok:true, ready:true` 后读取版本、引擎与显卡；对拒绝连接、超时、HTTP 错误、非本机服务响应给出不同提示；不发送 PNG、不启动程序、不回显未经校验内容。
- 设置页「本机 PaddleOCR-VL 服务」顶部显示检测中/已连接（含服务版本与显卡）/未就绪；提供「重新检测」；保存新地址后自动检测；停用或卸载时中止探测并忽略迟到响应。仍只接受 `127.0.0.1` HTTP 回环地址。
- 识别连接失败的新提示写明实际地址，并解释「本机服务未启动、已退出或端口不一致」，明确「仅安装或启用插件不会启动服务」，指向 `start-local-ocr.cmd` 和端口一致性。仍不自动重试失败请求、不静默换端口、不静默回退其它提供方。
- README 重写为面向首次使用者的说明：开头显著提醒插件不含引擎、不会自动启动；启动步骤前置为必需；解释关闭服务窗口/重启后需重新启动；更新常见问题、限制和0.1.2本地包名，不再声称「尚未上架」。CHANGELOG 只写用户可见变化。`manifest.json`、`package.json`、`local-service/server.py` 自报版本同步为 **0.1.2**。
- 新增 `.gitattributes` 并统一文本检出为 LF：解决上一版 Actions 重建 ZIP 时 `LICENSE` 从 Windows CRLF 变 LF、被门户判为同版本不同内容的构建差异。运行时仍只监听回环；未引入后台进程权限或自动启动代码。

### 验证与交付边界

- `pnpm test`：退出 0，**27/27 通过**（含原有 OCR 传输、超时、回滚等回归及新增健康探测：真实元数据映射、拒连、HTTP 错误、HTML/错误服务、not-ready、超时、调用方取消）。`pnpm build`：`tsc --noEmit` 与格式 4 打包通过。
- 交付候选：`dist/cgc.tau-paddleocr-vl-local-0.1.2.zip`，**15,035 字节**，SHA-256 `f27e80365fb1588e85fccc5066ad4f7cb0b6a8f5683cb4c9bd31466d7af8dd7a`；6 个成员均为 LF，仅 README、CHANGELOG、LICENSE、main.js、main.css、manifest.json。main.js SHA-256 `241d68426b7ba6076df1cc75b8aa0a48c9ab300d8cd870cd99f43220554d79d7`，main.css `a187b80308d734c1a6c26615c08d5392263bfd0eb6145da44942dd6d34d38eff`；manifest.version=0.1.2、integrity 与归档字节一致且含连接自检绑定代码。
- 真实服务探测（直接运行源码的 `probeLocalService`）：8765 就绪返回 `{ready:true,version:"0.1.2",gpu:"Vulkan0 · AMD Radeon 780M Graphics"}`；关闭的 8766 在约 4 ms 返回 `{ready:false}`，提示「服务未启动、已退出，或端口与设置不一致（ECONNREFUSED）」。这两条是本机回环实测，不是对真实教材识别精度的验证。
- **尚未执行**：未在官方 Tau 0.79.1 界面安装并点按本次新构建的 0.1.2 ZIP，也未验证真实教材整本处理的质量/耗时；需由0.1.2审查/安装后单独验收。保留此边界，不以单测或健康检查冒充界面验收。

## 0.2.0：由 Tau 托管引擎的官方式体验

### 目标与边界

- 用户在理解官方内置 OCR（宿主拥有并启动随包 `tau-ocr.exe`）与第三方插件能力差异后，明确选择「一次安装引擎，之后全自动」。本版不把约 3 GB 运行时塞进 ZIP，也不承诺新电脑免安装；改造目标是装好引擎后，Tau 内不再需要任何启动命令或服务窗口。
- 0.2.0 的公开后台采用官方 `defineBackend`、`ctx.rpc.register`、`ctx.process.run`：manifest 声明 `activation:on-demand`、`lifetime:persistent`、`scope:application`，只在识别或用户手动启动时激活，不随 Tau 启动常开。`systemAccess` 如实列出 `filesystem/network/process`，并在 README 解释授权用途；不申请数据业务权限。

### 实现摘要

- `src/engine-manager.ts`：本机引擎状态机 stopped → starting → ready → failed；每个 Tau OCR 任务向后台申请租约，批内复用同一实例/端口，多任务不重复拉起。最后租约释放后保留 15 秒热窗，随后自动结束整个受管进程；租约还有 15 分钟上限，防止 Tau 崩溃/RPC 回执丢失导致永驻。
- 自动发现已有兼容服务（仅 127.0.0.1:8765）并直接沿用，不结束手动启动的服务；否则选择空闲回环端口，避免与其它程序冲突。默认启动预算为 180 秒，期间轮询认证只读 `/health`；超时、非零退出或运行中断会保存并展示退出码/最后一段错误并回收该次启动，下一次 acquire 自动重新拉起。测试或嵌入方可显式传入更短的 `startTimeoutMs`；延长默认值是为了覆盖独立复制运行时的冷读和首次模型加载波动。
- `src/backend.ts`：注册 `engine.status/start/acquire/release/stop` 五个带输入输出校验的 RPC。后端通过 `ctx.process.run("ocr-engine", …, {timeoutMs:0})` 运行由宿主 Job 托管的外部程序；插件停用、Tau 退出、启动取消或超时时取消该受管任务。
- 启动路径经实际测试后改用固定编码 PowerShell 启动器（`Start-Process -Wait -PassThru`）：后台只把校验过的 Python 路径、server 路径和整数端口经环境变量传给 manifest 声明的工具，不拼接用户输入、不经过可注入的 shell 字符串。最初 cmd 引号方案在真实 Node 启动测试中失败，已废弃；PowerShell `&` 对 venv 的 GUI/launcher 子系统的异步返回问题也在实测中暴露并修正。
- `src/managed-ocr.ts` + `src/index.tsx`：每个 OCR 实例按任务租约；取消/完成后的 dispose 归还租约，失败释放不回显成新错误。设置页不再要求用户输入服务地址，只提供按需/启动中/已就绪/未就绪状态、启动/停止/重检；显示服务版本、Vulkan 显卡与自动回收说明。
- `local-service/register_runtime.py` + `register-local-runtime.cmd`：一次性登记项目根到一个不含机器路径的 per-user JSON（`%LOCALAPPDATA%\TauPaddleOCRVL\runtime.json`，schema=1）。`bootstrap.py` 的一次性安装末尾会自动登记。后台只接受完整 `.venv\Scripts\python.exe` + `local-service\server.py` 的根，并可显式用环境变量 `TAU_PADDLEOCR_VL_RUNTIME` 覆盖；不把本机绝对路径写入源码或插件包。README/CHANGELOG 改用“一次准备、装完由 Tau 托管”的用户语言。

### 验证记录（2026-12-27）

- `pnpm test`：退出 0，**38/38 通过**。新增 `tests/engine-manager.test.mjs` 7 项覆盖：登记解析与缺件、并发 acquire 单实例/多租约、空闲回收与重启、崩溃原因与恢复、启动超时/无运行时、沿用外部兼容服务不误杀、租约过期与 stop/dispose 取消。新增 `tests/managed-ocr.test.mjs` 4 项覆盖：任务内单租约与释放、预取消/等待中取消不泄租约不发送图片、后台授权拒绝与 dispose 容错、非法地址/租约失败关闭。原有 OCR URL、序列传输、畸形响应、超时与取消回归保留。
- `pnpm build`：`tsc --noEmit` 和格式 4 打包通过。最终候选 `dist/cgc.tau-paddleocr-vl-local-0.2.0.zip`：**21,458 字节**，SHA-256 `29b1547187651758025d19039773208cda93ec3d15c16fb5940e54a6b7686788`；成员 7 个（含 backend.js，全部 LF）：backend.js `3b6b31c25aaa027529f9ec5dc2c96091f48b6f9aaa6218cf9f8e58630aac4d30`，main.js `21f4f440b1f755d68640ed4bb601ac20c4ed62feb317bcdcb9bcc6b64be00db1`，main.css `fed40ae27ff24130b6a37aeeb0866ad06669fc6110adbc17b20c74c666b1a027`，manifest.json `9dbdc2e086ef9dc30a8d71f0a4a2584f524b0c80ec490fa4764e105bed5ecb35`，README.md `d1604ef2d536c3e4ca190406e3b88d97493b6b69a432cb2616e52d4f85607ffa`，CHANGELOG.md `2305b20e87224930f5688fdd3dc783c4068229f3455e18a6855cc5e78feab498`，LICENSE `c97f45e26ece942726c445f0c07bac5be59477615d3fc1a4f3afbf7c34d8005`。
- **真实引擎生命周期实测**（`oxr-research/managed-engine-live-test.mjs`，直接驱动交付的 EngineManager，以 manifest 的托管工具命令启动真实 `.venv` + server.py + llama-server，不经过人工开窗口）：首次 acquire 用时 **36,512 ms** 自动就绪于随机回环端口 63636，version 0.2.0、Vulkan0 AMD Radeon 780M、`/health ready:true`、`gpu_layers:19/19`；release 后短时保持 ready，空闲回收后状态 stopped；第二次 acquire 自动选择新端口 57439 再就绪；dispose 后 stopped，未留任何该项目的 python/llama 进程。之前废弃 cmd/& 启动器实验的孤儿进程已按 PID 树清理，最终 Start-Process 启动器生命周期正常。
- **官方 Tau 宿主加载验证**：将最终 ZIP 解到隔离的 `tau-dev-profile`，以该 profile 启动官方 Tau 源开发版；日志确认 `[plugin-package] Verified package { id: cgc.tau-paddleocr-vl-local }`，主进程加载 plugin-backend 模块并显示新版本 UI 资源，验证后已关闭隔离 Electron/Vite，仅保留备份；未动正在使用的官方用户配置或0.1.1安装。
- **未完成的验证边界**：没有在官方 Tau 界面实际点击「启动引擎」并完成首次后台授权弹窗/真实多页教材整本识别；所以不能声称0.2.0已通过官方审核或已上架。后台真实启动回收与官方宿主接受包分别验证，UI 的授权流、旋转状态与真实 OCR 端到端需上架前/审核后实测。
