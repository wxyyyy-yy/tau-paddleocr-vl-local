# RapidOCR 本机识别（GPU / DirectML）

为 Tau 桌面端添加一个真正在本机 GPU 上运行的文字识别提供方 **「RapidOCR · 本机 GPU」**。对扫描版 PDF 做文字识别时，插件把 Tau 渲染出的每页 PNG 发到本机回环服务；本机服务用 RapidOCR 加载**百度 PP-OCRv6 small** 检测、方向分类和识别模型，通过 **ONNX Runtime DirectML** 在 Windows 的 AMD GPU（含核显）上推理，再把逐行文字交回 Tau。

> 这是第三方插件，不是 Tau、百度或 RapidOCR 官方产品。它运行的是百度 PP-OCRv6 模型的 ONNX 版本，推理运行时是 RapidOCR + DirectML，**不是**官方 PaddlePaddle-GPU/CUDA 栈，也不是 1.3B 的 OXR 文档解析模型。页面不会发到互联网识别服务。
>
> **代际说明（2026-12-26 核对上游）：**截至 PaddleOCR v3.8.0（2026-12-03），百度最新的文档解析旗舰是 **PaddleOCR-VL-1.8（0.9B）**，最新一代轻量文字识别模型是 **PP-OCRv6**。本插件实际运行的是 RapidOCR 3.10.1 默认的 **PP-OCRv6 small** 检测/识别 ONNX 模型，不是 PaddleOCR-VL-1.8、PP-OCRv6 更高规格版本或官方 PaddlePaddle-GPU 栈；不要把它当作百度最新旗舰精度。

## 能做什么

- 在 Tau 的文字识别引擎列表里增加「RapidOCR · 本机 GPU」，标记为真正的本地提供方（`processing: local`）。
- 本机服务只监听 `127.0.0.1:8765`；插件设置只接受 `http://127.0.0.1:端口`，拒绝 localhost 主机名、局域网和公网地址。
- 逐页串行：每页发送一张原始 PNG，返回 RapidOCR 检测到的逐行文字、置信度（0–1）和归一化四点多边形。Tau 目前只消费文字；每行成为一个文本块，Tau 按换行拼接。
- 空白页返回空块；非空页按 RapidOCR 输出的阅读顺序返回。任何一页失败，整次识别报错，不返回残缺结果。
- 超时、任务取消、服务未启动、返回格式异常都会转成可读的中文提示；取消信号会中止在途请求。

## 环境与启动

本工作区已准备好**项目私有**的 Python 3.12.14 环境：`tau-rapidocr-local-plugin/.venv`。其中安装了 RapidOCR 3.10.1、ONNX Runtime DirectML 1.24.4 以及锁定的传递依赖（见 `local-service/requirements.lock.txt`）；模型文件位于该环境的 `Lib/site-packages/rapidocr/models`：

- `PP-OCRv6_det_small.onnx`：9,929,594 字节（检测，百度 PP-OCRv6 small）
- `PP-OCRv6_rec_small.onnx`：21,234,383 字节（识别，百度 PP-OCRv6 small）
- `ch_ppocr_mobile_v2.0_cls_mobile.onnx`：585,532 字节（方向分类）

这些文件不占系统 Python、未写入 Tau 安装目录。`.venv` 不随插件 ZIP 分发，也不进 Git；若把项目移到别处，需要重建环境并安装锁定依赖（安装阶段需要联网，模型随 RapidOCR 环境准备；识别运行时服务只监听回环，不调用远程 API）。

### 启动本机 GPU 服务

在本项目根目录双击 `start-local-ocr.cmd`，或在终端运行：

```bat
cd /d tau-rapidocr-local-plugin
start-local-ocr.cmd
```

等待窗口显示「引擎就绪：… ONNX Runtime 1.24.4 DirectML GPU」及「仅监听本机回环：http://127.0.0.1:8765/health」。保持该窗口开启；按 `Ctrl+C` 停止。端口冲突时可运行 `start-local-ocr.cmd --port 8766`，并到插件设置里把地址改成 `http://127.0.0.1:8766`。

服务启动时会检查 ONNX Runtime 是否提供 `DmlExecutionProvider`，并在首次识别后核对检测、方向分类、识别三个会话的首选执行提供程序都是 DirectML；如果显卡驱动或运行时不可用，会启动失败，**不会悄悄退回 CPU**。

### 在 Tau 中使用

1. 需要 Tau 桌面端 0.78.1 或更高版本；通过插件中心（上架后）或明确支持开发包格式的 Tau 开发版加载 `dist` 中的 ZIP。Tau 0.78.4 正式版不能直接安装本地构建 ZIP。
2. 启用「RapidOCR 本机识别」，在它的设置项「本机 RapidOCR 服务」确认地址是 `http://127.0.0.1:8765` 并保存。
3. 在 Tau 的文字识别引擎中选择「RapidOCR · 本机 GPU」，对扫描版 PDF 发起文字识别。
4. 在 Tau 的识别结果或 Notebook 中查看文字。Tau 会按自己的流程回填页码和正文。

## 实测记录（仅限当前机器与合成样本）

测试日期：2026-12-26；环境：Windows x64、AMD Radeon 780M Graphics（AMD 驱动 32.0.32031.5009）、Python 3.12.14、RapidOCR 3.10.1、ONNX Runtime DirectML 1.24.4、CPU 基线运行时 ONNX Runtime 1.32.0。测试图是项目内自绘的 `tests/fixtures/synthetic-page.png`（1100×520、37,200 字节，无版权或个人数据）。

- **确认用了 GPU 执行提供程序**：ONNX Runtime 列出 `DmlExecutionProvider` 和 `CPUExecutionProvider`，DirectML 排第一；RapidOCR 日志显示三个模型均选择 DirectML；服务在首次识别后逐会话校验首选为 `DmlExecutionProvider`。
- **DirectML 引擎直接调用**：首次含懒加载 4.02 秒（驱动/着色器缓存初始状态）；随后两次稳态整次调用 281.0 ms、299.5 ms（引擎内部约 270.6 / 289.1 ms，其中检测约 138–146 ms、方向分类约 7 ms、识别约 126–135 ms）。这是同一进程、同一张 DML 合成页的短测，不是统计基准。
- **CPU 参考**：同一 RapidOCR 3.10.1 + PP-OCRv6 small、CPU ONNX Runtime 1.32.0，冷启动首次引擎内部约 1.054 秒（进程墙钟约 1.73 秒）。该值与 DirectML 冷/热结果不是同温同轮对照，因此这里只报告事实，不宣称加速倍数。
- **插件客户端 → HTTP 本机服务**：真实 DirectML 服务首次冷请求端到端 1,568 ms，返回 6 个文本块；文字包括 `OXR API 连接测试样例`、`已知公式：a² + b² = c²`、`END OF PROBE`。插件自带离线单测另以模拟响应覆盖串行、超时、取消、格式异常与回环限制。

## 能力与限制（请先读）

- **不是 OXR 的替代品**：PP-OCRv6 small 输出的是逐行纯文字。公式中的上标通常变成普通 Unicode（合成页输出 `a² + b² = c²`），不会转成 LaTeX；没有 Markdown 表格、版式重建、阅读顺序模型或图片区域输出。
- 仅实测了这张自绘白底印刷体页面（中文、英文、数字、简单公式）。真实教材、手写、旋转/竖排、低清扫描、复杂公式、表格与混合版面的准确率未验证；本机 GPU 与 CPU 的长期速度/发热也未做受控对比。
- **尚未在 Tau 客户端里加载本机实测**：选单出现、设置页渲染、Notebook 回填、取消和停用清理均待开发版或插件中心验收。文件“能构建”与“引擎能识别”不等于 Tau 内已验证。
- 仅验证了这一台 Windows AMD 核显机器的 DirectML 路径，未验证 NVIDIA、独显、其他 AMD 型号、Linux、远程 GPU 或官方 PaddleOCR 3.8.0/PaddlePaddle-GPU。

## 隐私、权限与停止/回滚

- 识别只向 `http://127.0.0.1:端口` 发请求，插件不访问任何互联网识别服务；服务工作在内存中，不保存上传的 PNG 或识别文字。
- 服务为了能从 Tau 插件（Electron 页面）调用，允许本机回环 CORS；接口**没有账号或令牌鉴权**，但只绑定 `127.0.0.1`，不提供对外监听参数。请勿用端口转发、反向代理或其他工具把它暴露到网络；只在自己的可信电脑上运行。
- 停止服务按窗口 `Ctrl+C`；临时不用可在 Tau 停用插件。彻底移除时关闭服务并删除 `tau-rapidocr-local-plugin` 项目目录即可；它不修改 Tau 安装目录、系统 Python 或其他工作区。上一版 OXR 远程插件位于独立目录，未被本版本改写。
- `LICENSE` 是插件代码的 MIT 许可证。RapidOCR 包元数据为 Apache-2.0，ONNX Runtime 为 MIT；百度 PP-OCR 模型、PaddleOCR 名称及各自文档遵循上游许可与条款，本插件不重新分发模型文件到 ZIP。
