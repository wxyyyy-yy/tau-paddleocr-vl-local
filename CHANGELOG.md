# 更新记录

## 0.1.1

- 修复在 Tau 中导入扫描 PDF 时识别请求可能返回 HTTP 411、导致 OCR 无法回传文字的问题，现在由已启用的本机 OCR 处理页面。

## 0.1.0

- 新增「PaddleOCR-VL-1.8 · 本机核显」OCR 提供方，使用百度官方 PaddleOCR-VL-1.8-0.9B 权重在本机核显识别 PDF 页面。
- 输出按阅读顺序排列的文本块，保留行内公式文本；当前 Tau OCR 通道不保留富 Markdown 排版。
- 新增「本机 PaddleOCR-VL 服务」设置，只允许本机回环地址，并给出首次启动与能力边界提示。
- 新增 `setup-local-runtime.cmd`、`check-local-runtime.cmd`、`start-local-ocr.cmd`：分别用于准备本机引擎、只读自检与启动服务。
- 服务仅监听 `127.0.0.1:8765`，上传页面只在内存中处理；GPU 不可用时明确报错。仅支持 Windows x64 桌面端和官方要求的 Tau 版本。
