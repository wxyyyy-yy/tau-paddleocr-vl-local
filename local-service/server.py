#!/usr/bin/env python3
"""Tau RapidOCR localhost-only HTTP OCR service.

Accepts raw image/png on POST /ocr and returns JSON blocks. Binds only to
127.0.0.1, keeps images in process memory, and never writes uploads to disk.
"""
from __future__ import annotations

import argparse
import json
import math
import re
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any
from urllib.parse import urlsplit

SERVICE_NAME = "tau-rapidocr-local"
SERVICE_VERSION = "1.0.0"
MAX_IMAGE_BYTES = 16 * 1024 * 1024
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


class RequestError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def _clamp_unit(value: float) -> float:
    return round(min(1.0, max(0.0, value)), 6)


def format_blocks(result: Any) -> dict[str, Any]:
    """Convert a RapidOCROutput to JSON-safe Tau OCR blocks (in engine order)."""
    txts = getattr(result, "txts", None) or ()
    scores = getattr(result, "scores", None) or ()
    boxes = getattr(result, "boxes", None)
    image = getattr(result, "img", None)
    shape = getattr(image, "shape", None)
    width = int(shape[1]) if shape is not None and len(shape) >= 2 else 0
    height = int(shape[0]) if shape is not None and len(shape) >= 2 else 0
    blocks: list[dict[str, Any]] = []
    for index, raw_text in enumerate(txts):
        if raw_text is None:
            continue
        text = str(raw_text)
        if not text.strip():
            continue
        block: dict[str, Any] = {"text": text}
        if index < len(scores):
            try:
                confidence = float(scores[index])
                if math.isfinite(confidence):
                    block["confidence"] = _clamp_unit(confidence)
            except (TypeError, ValueError):
                pass
        if width > 0 and height > 0 and boxes is not None and index < len(boxes):
            try:
                polygon = []
                for point in boxes[index]:
                    x = float(point[0]) / width
                    y = float(point[1]) / height
                    if not (math.isfinite(x) and math.isfinite(y)):
                        raise ValueError("non-finite box coordinate")
                    polygon.append({"x": _clamp_unit(x), "y": _clamp_unit(y)})
                if len(polygon) >= 3:
                    block["polygon"] = polygon
            except (IndexError, TypeError, ValueError):
                pass
        blocks.append(block)
    elapsed = getattr(result, "elapse", None)
    elapsed_ms = round(float(elapsed) * 1000, 1) if isinstance(elapsed, (int, float)) else None
    return {"blocks": blocks, "width": width, "height": height, "elapsed_ms": elapsed_ms}


class RapidOcrEngine:
    label = "RapidOCR 3.10.1 · Baidu PP-OCRv6 small · ONNX Runtime 1.24.4 DirectML GPU"

    def __init__(self) -> None:
        # Import lazily so the HTTP/format helpers stay lightweight for tests.
        import onnxruntime as ort
        from rapidocr import RapidOCR

        if "DmlExecutionProvider" not in ort.get_available_providers():
            raise RuntimeError("DirectML GPU execution provider is unavailable; install onnxruntime-directml and check the AMD driver.")
        self._ort_version = ort.__version__
        # DirectML is opt-in in RapidOCR. Without this flag it would silently use the CPU.
        self._engine = RapidOCR(params={"EngineConfig.onnxruntime.use_dml": True})
        self.providers = ["DmlExecutionProvider", "CPUExecutionProvider"]

    def _assert_directml_active(self) -> None:
        found: set[str] = set()
        for name in ("text_det", "text_cls", "text_rec"):
            component = getattr(self._engine, name, None)
            wrapper = getattr(component, "session", None)
            session = getattr(wrapper, "session", None)
            if session is None:
                raise RuntimeError("DirectML verification failed: %s session is not initialized" % name)
            providers = list(session.get_providers())
            if not providers or providers[0] != "DmlExecutionProvider":
                raise RuntimeError("DirectML verification failed for %s: %s" % (name, providers))
            found.update(providers)
        self.providers = sorted(found, key=lambda name: 0 if name == "DmlExecutionProvider" else 1)

    def recognize(self, png: bytes) -> dict[str, Any]:
        started = time.perf_counter()
        result = self._engine(png)
        self._assert_directml_active()
        formatted = format_blocks(result)
        formatted["elapsed_ms"] = round((time.perf_counter() - started) * 1000, 1)
        return formatted


class LocalOcrServer(HTTPServer):
    allow_reuse_address = True

    def __init__(self, address: tuple[str, int], engine: Any) -> None:
        super().__init__(address, LocalOcrHandler)
        self.engine = engine


class LocalOcrHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "TauRapidOCR/1.0.0"
    sys_version = ""

    server: LocalOcrServer

    def log_message(self, fmt: str, *args: Any) -> None:
        sys.stderr.write("[local-ocr] %s %s\n" % (time.strftime("%H:%M:%S"), fmt % args))
        sys.stderr.flush()

    def _cors(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Accept")
        self.send_header("Access-Control-Max-Age", "600")

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _error(self, status: int, code: str, message: str) -> None:
        self._send_json(status, {"ok": False, "error": {"code": code, "message": message}})

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self._cors()
        self.end_headers()

    def do_GET(self) -> None:
        path = urlsplit(self.path).path
        if path == "/health":
            self._send_json(200, {
                "ok": True,
                "service": SERVICE_NAME,
                "version": SERVICE_VERSION,
                "ready": True,
                "engine": self.server.engine.label,
                "accelerator": "DirectML GPU",
                "providers": list(getattr(self.server.engine, "providers", [])),
                "max_image_bytes": MAX_IMAGE_BYTES,
            })
            return
        self._error(404, "not_found", "只提供 GET /health 与 POST /ocr。")

    def do_POST(self) -> None:
        if urlsplit(self.path).path != "/ocr":
            self._error(404, "not_found", "只提供 GET /health 与 POST /ocr。")
            return
        content_type = self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
        if content_type != "image/png":
            self._error(415, "unsupported_media_type", "请以 image/png 原始请求体发送单页 PNG。")
            return
        raw_length = self.headers.get("Content-Length")
        if raw_length is None or not re.fullmatch(r"[0-9]+", raw_length.strip()):
            self._error(411, "length_required", "缺少有效的 Content-Length。")
            return
        length = int(raw_length.strip())
        if length <= 0:
            self._error(400, "empty_image", "请求体为空，请发送一页 PNG。")
            return
        if length > MAX_IMAGE_BYTES:
            self.close_connection = True
            self._error(413, "image_too_large", "页面 PNG 超过 16 MiB 上限，请降低渲染尺寸。")
            return
        png = self.rfile.read(length)
        if len(png) != length:
            self.close_connection = True
            self._error(400, "incomplete_image", "上传的 PNG 数据不完整。")
            return
        if not png.startswith(PNG_SIGNATURE):
            self._error(400, "invalid_png", "请求体不是有效的 PNG 图片。")
            return
        started = time.perf_counter()
        try:
            result = self.server.engine.recognize(png)
        except Exception as error:  # Keep stack/internal paths out of the HTTP reply.
            self.log_message("OCR failed: %s: %s", type(error).__name__, str(error)[:240].replace("\n", " "))
            self._error(500, "ocr_failed", "本机 RapidOCR 识别失败，请查看服务窗口的日志。")
            return
        payload = {"ok": True, "service": SERVICE_NAME, "version": SERVICE_VERSION, "engine": self.server.engine.label, "providers": list(self.server.engine.providers)}
        payload.update(result)
        payload["elapsed_ms"] = round((time.perf_counter() - started) * 1000, 1)
        self._send_json(200, payload)


def main() -> int:
    parser = argparse.ArgumentParser(description="Tau RapidOCR localhost-only OCR service")
    parser.add_argument("--port", type=int, default=8765, help="loopback port (default: 8765)")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("--port must be between 1 and 65535")
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass
    print("Starting Tau RapidOCR local service (Baidu PP-OCRv6 models / ONNX Runtime DirectML GPU)...", flush=True)
    try:
        engine = RapidOcrEngine()
    except Exception as error:
        print("无法启动 DirectML GPU OCR 引擎：%s" % error, file=sys.stderr, flush=True)
        return 1
    try:
        server = LocalOcrServer(("127.0.0.1", args.port), engine)
    except OSError as error:
        print("无法监听 127.0.0.1:%d：%s。端口可能已被占用，请关闭旧服务或使用 --port 换一个端口。" % (args.port, error), file=sys.stderr, flush=True)
        return 1
    print("引擎就绪：%s" % engine.label, flush=True)
    print("仅监听本机回环：http://127.0.0.1:%d/health" % args.port, flush=True)
    print("按 Ctrl+C 停止服务。运行期间页面只在内存中处理，不写入磁盘。", flush=True)
    try:
        server.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        print("\n正在停止本机 OCR 服务...", flush=True)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
