# 更新记录

## 0.1.0

- 新增「RapidOCR · 本机 GPU」文字识别提供方：加载百度的 PP-OCRv6 small 检测、方向分类与识别模型，通过 ONNX Runtime DirectML 在本机 GPU（AMD 核显可用）上逐页识别。
- 新增「本机 RapidOCR 服务」设置：只接受 `http://127.0.0.1:端口`，拒绝把页面发往 localhost 主机名、局域网或公网地址。
- 提供 `start-local-ocr.cmd` 一键启动本机服务；服务只监听 `127.0.0.1:8765`，启动时检查 DirectML，若 GPU 不可用或会话未走 DirectML 会明确报错，不静默降级到 CPU。
- 逐页串行并遵守 Tau 的单次识别时间预算；服务未启动、超时、取消或返回异常时给出明确提示。
- 输出为逐行文字与置信度，不提供公式 LaTeX、Markdown 表格或 OXR 版面重建；仅支持 Tau 桌面端 0.78.1 或更高版本。
