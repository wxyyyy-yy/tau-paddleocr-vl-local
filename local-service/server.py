#!/usr/bin/env python3
"""Tau PaddleOCR-VL-1.8 localhost-only OCR service.

The 0.9B recognition VLM runs as official BF16 GGUF weights in llama.cpp's
Vulkan backend on the Radeon integrated GPU. PaddleOCR 3.8's PP-DocLayoutV4
layout stage runs on CPU in this private environment. Images are processed in
memory only; HTTP uploads and OCR text are never written to disk.
"""
from __future__ import annotations

import argparse
import atexit
import hashlib
import hmac
import json
import math
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent.parent
SERVICE_NAME = "tau-paddleocr-vl-local"
SERVICE_VERSION = "0.2.0"
MAX_IMAGE_BYTES = 16 * 1024 * 1024
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
MODEL_ALIAS = "PaddleOCR-VL-1.8-0.9B"
LLAMA_DIR = ROOT / "vendor" / "llama-b13712-vulkan"
LLAMA_EXE = LLAMA_DIR / "llama-server.exe"
MODEL_DIR = ROOT / "models"
MODEL_FILES = {
    "PaddleOCR-VL-1.8-GGUF.gguf": ("01583c92c074f87c87b6b79f40097848fdc79c752eb312dd77dfed4af61414ac", 935768736),
    "PaddleOCR-VL-1.8-GGUF-mmproj.gguf": ("7562bdda11508e21e988791409a01b2e65a7e7dd97d8ecd5baec475ec76ab567", 881770560),
}
LABEL = "PaddleOCR 3.8.0 · PaddleOCR-VL-1.8-0.9B (Baidu official BF16 GGUF) · llama.cpp b13712 Vulkan GPU"
LAYOUT_BACKEND_ENV = "TAU_OCR_LAYOUT_BACKEND"
LAYOUT_ONNX_DIR = MODEL_DIR / "paddlex" / "official_models" / "PP-DocLayoutV4_onnx"
LAYOUT_ONNX_SHA256 = "47e158c877ba082674a00463e01a52aa84917f3ba5a2c77731688c85eb4b6e75"
LAYOUT_ONNX_BYTES = 136832715


class RequestError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


class EngineStartError(RuntimeError):
    pass


def _clamp_unit(value: float) -> float:
    return round(min(1.0, max(0.0, value)), 6)


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(4 * 1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _local_cache_environment() -> None:
    """Keep Paddle/PaddleX caches inside this project, never in the user profile."""
    home = MODEL_DIR / "paddle-home"
    temp = home / "tmp"
    for directory in (home, temp, MODEL_DIR / "paddlex"):
        directory.mkdir(parents=True, exist_ok=True)
    os.environ["USERPROFILE"] = str(home)
    os.environ["HOME"] = str(home)
    os.environ["TEMP"] = str(temp)
    os.environ["TMP"] = str(temp)
    os.environ["HF_HOME"] = str(home / ".cache" / "huggingface")
    os.environ["MODELSCOPE_CACHE"] = str(home / ".modelscope")
    os.environ["PADDLE_PDX_CACHE_HOME"] = str(MODEL_DIR / "paddlex")
    os.environ["PADDLE_PDX_MODEL_SOURCE"] = "BOS"
    os.environ["PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK"] = "True"


def _free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _unwrap_result(result: Any) -> dict[str, Any]:
    """PaddleX Result -> its res mapping, tolerating mapping or .json forms."""
    for candidate in (getattr(result, "json", None), result):
        if callable(candidate):
            candidate = candidate()
        if isinstance(candidate, str):
            candidate = json.loads(candidate)
        if isinstance(candidate, dict):
            if isinstance(candidate.get("res"), dict):
                return candidate["res"]
            if "parsing_res_list" in candidate:
                return candidate
    raise ValueError("PaddleX returned an unexpected result shape")


def format_result(result: Any, width: int, height: int) -> dict[str, Any]:
    """Turn official parsing_res_list into Tau OCR blocks in reading order."""
    res = _unwrap_result(result)
    raw_blocks = res.get("parsing_res_list")
    if not isinstance(raw_blocks, list):
        raise ValueError("PaddleOCR-VL result has no parsing_res_list")
    blocks: list[dict[str, Any]] = []
    for item in raw_blocks:
        if not isinstance(item, dict):
            continue
        text = item.get("block_content")
        if not isinstance(text, str) or not text.strip():
            continue
        block: dict[str, Any] = {"text": text}
        bbox = item.get("block_bbox")
        if width > 0 and height > 0 and isinstance(bbox, (list, tuple)) and len(bbox) == 4:
            try:
                x1, y1, x2, y2 = (float(v) for v in bbox)
                if all(math.isfinite(v) for v in (x1, y1, x2, y2)):
                    block["polygon"] = [
                        {"x": _clamp_unit(x1 / width), "y": _clamp_unit(y1 / height)},
                        {"x": _clamp_unit(x2 / width), "y": _clamp_unit(y1 / height)},
                        {"x": _clamp_unit(x2 / width), "y": _clamp_unit(y2 / height)},
                        {"x": _clamp_unit(x1 / width), "y": _clamp_unit(y2 / height)},
                    ]
            except (TypeError, ValueError):
                pass
        if isinstance(item.get("block_label"), str):
            block["label"] = item["block_label"]
        blocks.append(block)
    formatted: dict[str, Any] = {"blocks": blocks, "width": width, "height": height}
    markdown = _extract_markdown(result, res)
    if markdown is not None:
        formatted["markdown"] = markdown
    return formatted


def _extract_markdown(result: Any, res: dict[str, Any]) -> str | None:
    """Best-effort access to official Markdown output (the plugin ignores it)."""
    candidates: list[Any] = [getattr(result, "markdown", None), res.get("markdown")]
    for candidate in candidates:
        if isinstance(candidate, dict):
            for key in ("markdown_texts", "markdown_text", "markdown"):
                value = candidate.get(key)
                if isinstance(value, str) and value.strip():
                    return value
    return None


class PaddleVlEngine:
    label = LABEL

    def __init__(self) -> None:
        self.proc: subprocess.Popen[bytes] | None = None
        self._log_fd: int | None = None
        self.log_path = ROOT / "logs" / "llama-server.log"
        self._pipeline: Any = None
        self.layout_backend = "paddle"
        self.gpu_name = ""
        self.gpu_layers = ""
        self._lock = threading.Lock()
        self._closed = False
        _local_cache_environment()
        self._verify_installed_files()
        self._start_llama()
        atexit.register(self.close)
        try:
            self._load_pipeline()
        except Exception:
            self.close()
            raise

    def _verify_installed_files(self) -> None:
        if not LLAMA_EXE.is_file():
            raise EngineStartError("找不到 llama-server.exe，请保持 vendor/llama-b13712-vulkan 完整。")
        for name, (sha256, size) in MODEL_FILES.items():
            path = MODEL_DIR / name
            if not path.is_file():
                raise EngineStartError(f"缺少官方模型文件 models/{name}。")
            if path.stat().st_size != size:
                raise EngineStartError(f"模型文件大小不匹配：{name}。请重新获取官方文件。")
            if _sha256(path) != sha256:
                raise EngineStartError(f"模型 SHA-256 不匹配：{name}。拒绝加载被改动的权重。")

    def _launch(self, args: list[str], log_path: Path) -> None:
        self.log_path = log_path
        self._log_fd = os.open(str(log_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        self.proc = subprocess.Popen(
            args, cwd=str(LLAMA_DIR), stdin=subprocess.DEVNULL, stdout=self._log_fd,
            stderr=subprocess.STDOUT, creationflags=creationflags,
        )

    def _wait_healthy(self) -> None:
        deadline = time.monotonic() + 90.0
        while time.monotonic() < deadline:
            if self.proc is None or self.proc.poll() is not None:
                raise EngineStartError("llama-server 在加载期间退出，请检查 logs 下的 llama 运行日志。")
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{self.llama_port}/health", timeout=1.0) as reply:
                    if reply.status == 200 and json.loads(reply.read()).get("status") == "ok":
                        return
            except Exception:
                pass
            time.sleep(0.25)
        raise EngineStartError("llama-server 在 90 秒内未就绪。")

    def _terminate_current(self) -> None:
        proc = self.proc
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=8)
            except Exception:
                try:
                    proc.kill()
                    proc.wait(timeout=5)
                except Exception:
                    pass
        self.proc = None
        if self._log_fd is not None:
            try:
                os.close(self._log_fd)
            except OSError:
                pass
            self._log_fd = None

    def _start_llama(self) -> None:
        self.log_path.parent.mkdir(parents=True, exist_ok=True)
        self.llama_port = _free_loopback_port()
        self.llama_url = f"http://127.0.0.1:{self.llama_port}/v1"
        base = [
            str(LLAMA_EXE), "--model", str(MODEL_DIR / "PaddleOCR-VL-1.8-GGUF.gguf"),
            "--mmproj", str(MODEL_DIR / "PaddleOCR-VL-1.8-GGUF-mmproj.gguf"),
            "--alias", MODEL_ALIAS, "--device", "Vulkan0", "--n-gpu-layers", "99",
            "--host", "127.0.0.1", "--port", str(self.llama_port), "--ctx-size", "16384",
            "--parallel", "1", "--log-colors", "off",
        ]
        # Phase 1: verbose startup on a throwaway instance. It receives no image
        # or request; verbose logs can contain prompts, so they are never kept for
        # an inference-serving process. We only use its load-time device proof.
        try:
            self._launch(base + ["--verbose"], ROOT / "logs" / "llama-startup-verified.log")
            self._wait_healthy()
            self._assert_vulkan_active()
        except Exception as error:
            self.close()
            if isinstance(error, EngineStartError):
                raise
            raise EngineStartError(f"无法启动 llama-server：{error}") from error
        self._terminate_current()
        # Phase 2: quiet instance serves every OCR request. Its default log has
        # timing/slot events only, never parsed prompts or generated OCR text.
        try:
            self._launch(base, ROOT / "logs" / "llama-server.log")
            self._wait_healthy()
        except Exception as error:
            self.close()
            if isinstance(error, EngineStartError):
                raise
            raise EngineStartError(f"无法启动 llama-server：{error}") from error

    def _assert_vulkan_active(self) -> None:
        # Verbose load-time logs are the ground truth for device assignment.
        text = self.log_path.read_text(encoding="utf-8", errors="replace")
        device = re.search(r"using device (Vulkan\d+) \(([^\n()]+)\)", text)
        layers = re.findall(r"offloaded\s+(\d+)/(\d+)\s+layers to GPU", text)
        mmproj_gpu = re.search(r"mtmd_context:\s+(Vulkan\d+) compute buffer size", text)
        if not device or not layers or layers[-1][0] != layers[-1][1] or not mmproj_gpu:
            raise EngineStartError("GPU 校验失败：0.9B 权重或视觉投影器没有完整分配给 Vulkan GPU，拒绝在 CPU 上静默运行。")
        self.gpu_name = f"{device.group(1)} · {device.group(2).strip()}"
        self.gpu_layers = f"{layers[-1][0]}/{layers[-1][1]}"

    def _load_pipeline(self) -> None:
        # Imports are lazy: pure HTTP/format tests do not pay model import cost.
        backend = os.environ.get(LAYOUT_BACKEND_ENV, "paddle").strip().lower()
        if backend not in ("paddle", "onnxruntime"):
            raise EngineStartError(f"{LAYOUT_BACKEND_ENV} 只支持 paddle 或 onnxruntime。")
        from paddleocr import PaddleOCRVL

        started = time.perf_counter()
        if backend == "paddle":
            self._pipeline = PaddleOCRVL(
                pipeline_version="v1.8", vl_rec_backend="llama-cpp-server", vl_rec_server_url=self.llama_url,
                vl_rec_api_model_name=MODEL_ALIAS, vl_rec_max_concurrency=1, use_layout_deform=True, device="cpu",
            )
        else:
            # Scope the official pre-exported layout model to ONNX Runtime only.
            # The recognition VLM stays on its verified Vulkan llama.cpp server.
            model_path = LAYOUT_ONNX_DIR / "inference.onnx"
            config_path = LAYOUT_ONNX_DIR / "inference.yml"
            if not model_path.is_file() or not config_path.is_file():
                raise EngineStartError("ONNX 版式后端缺少官方 inference.onnx 或 inference.yml。")
            if model_path.stat().st_size != LAYOUT_ONNX_BYTES or _sha256(model_path) != LAYOUT_ONNX_SHA256:
                raise EngineStartError("官方 PP-DocLayoutV4 ONNX 模型完整性校验失败，拒绝加载。")
            try:
                import onnxruntime as ort
                from paddlex.inference import load_pipeline_config
            except ImportError as error:
                raise EngineStartError("启用 ONNX 版式后端需要安装 requirements.lock.txt 中固定的 onnxruntime。") from error
            config = load_pipeline_config("PaddleOCR-VL-1.8")
            layout = config["SubModules"]["LayoutDetection"]
            layout["engine"] = "onnxruntime"
            layout["model_dir"] = str(LAYOUT_ONNX_DIR)
            layout["engine_config"] = {
                "providers": ["CPUExecutionProvider"], "intra_op_num_threads": 4, "inter_op_num_threads": 1,
            }
            self._pipeline = PaddleOCRVL(
                pipeline_version="v1.8", paddlex_config=config, engine_config={},
                vl_rec_backend="llama-cpp-server", vl_rec_server_url=self.llama_url,
                vl_rec_api_model_name=MODEL_ALIAS, vl_rec_max_concurrency=1, use_layout_deform=True, device="cpu",
            )
            self.layout_backend = f"onnxruntime {ort.__version__}"
        self._pipeline_ready_seconds = round(time.perf_counter() - started, 1)

    def recognize(self, png: bytes) -> dict[str, Any]:
        if self._closed or self._pipeline is None:
            raise RuntimeError("engine is not ready")
        import cv2
        import numpy as np

        started = time.perf_counter()
        decoded = cv2.imdecode(np.frombuffer(png, dtype=np.uint8), cv2.IMREAD_COLOR)
        if decoded is None:
            raise ValueError("PNG could not be decoded")
        height, width = decoded.shape[:2]
        with self._lock:
            results = self._pipeline.predict(decoded)
            if not isinstance(results, list) or len(results) != 1:
                raise RuntimeError("expected exactly one page result")
            formatted = format_result(results[0], int(width), int(height))
        formatted["elapsed_ms"] = round((time.perf_counter() - started) * 1000, 1)
        return formatted

    def health(self) -> dict[str, Any]:
        return {
            "engine": self.label, "accelerator": "Vulkan GPU (PaddleOCR-VL-1.8 recognition VLM)",
            "gpu": self.gpu_name, "gpu_layers": self.gpu_layers, "backend": "llama-cpp-server",
            "layout_device": ("cpu (PP-DocLayoutV4 / " + ("official ONNX · " + self.layout_backend if self.layout_backend != "paddle" else "PaddlePaddle 3.3.1") + ")"),
        }

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        proc = getattr(self, "proc", None)
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=8)
            except Exception:
                try:
                    proc.kill()
                    proc.wait(timeout=5)
                except Exception:
                    pass
        self.proc = None
        fd = getattr(self, "_log_fd", None)
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
            self._log_fd = None


class LocalOcrServer(HTTPServer):
    allow_reuse_address = True

    def __init__(self, address: tuple[str, int], engine: Any, auth_token: str) -> None:
        super().__init__(address, LocalOcrHandler)
        self.engine = engine
        self.auth_token = auth_token


class LocalOcrHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "TauPaddleOCRVL/" + SERVICE_VERSION
    sys_version = ""
    server: LocalOcrServer

    def log_message(self, fmt: str, *args: Any) -> None:
        # Only method/path/status/elapsed are logged, never request bodies or OCR text.
        sys.stderr.write("[paddleocr-vl-local] %s %s\n" % (time.strftime("%H:%M:%S"), fmt % args))
        sys.stderr.flush()

    def _authorized(self) -> bool:
        # Authentication is checked before routing, content-type, length or body reads.
        header = self.headers.get("Authorization")
        if header is None:
            return False
        scheme, separator, provided = header.partition(" ")
        if separator != " " or scheme.lower() != "bearer" or len(provided) != 64:
            return False
        return hmac.compare_digest(provided, self.server.auth_token)

    def _send_json(self, status: int, payload: dict[str, Any], extra_headers: dict[str, str] | None = None) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        for name, value in (extra_headers or {}).items():
            self.send_header(name, value)
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _error(self, status: int, code: str, message: str, extra_headers: dict[str, str] | None = None) -> None:
        self._send_json(status, {"ok": False, "error": {"code": code, "message": message}}, extra_headers)

    def _reject_unauthenticated(self) -> None:
        self.close_connection = True
        self._error(401, "unauthorized", "需要本次启动的临时访问令牌。", {"WWW-Authenticate": 'Bearer realm="tau-ocr-local"'})

    def _reject_method(self) -> None:
        if not self._authorized():
            self._reject_unauthenticated()
            return
        self.close_connection = True
        self._error(405, "method_not_allowed", "只允许 GET /health 与 POST /ocr。", {"Allow": "GET, POST"})

    def do_OPTIONS(self) -> None:
        self._reject_method()

    def do_HEAD(self) -> None:
        self._reject_method()

    def do_PUT(self) -> None:
        self._reject_method()

    def do_PATCH(self) -> None:
        self._reject_method()

    def do_DELETE(self) -> None:
        self._reject_method()

    def do_TRACE(self) -> None:
        self._reject_method()

    def do_CONNECT(self) -> None:
        self._reject_method()

    def do_GET(self) -> None:
        if not self._authorized():
            self._reject_unauthenticated()
            return
        if urlsplit(self.path).path == "/health":
            payload: dict[str, Any] = {"ok": True, "service": SERVICE_NAME, "version": SERVICE_VERSION, "ready": True, "max_image_bytes": MAX_IMAGE_BYTES, "auth": "bearer"}
            payload.update(self.server.engine.health())
            self._send_json(200, payload)
            return
        self._error(404, "not_found", "只提供 GET /health 与 POST /ocr。")

    def do_POST(self) -> None:
        if not self._authorized():
            self._reject_unauthenticated()
            return
        if urlsplit(self.path).path != "/ocr":
            self.close_connection = True
            self._error(404, "not_found", "只提供 GET /health 与 POST /ocr。")
            return
        content_type = self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
        if content_type != "image/png":
            self.close_connection = True
            self._error(415, "unsupported_media_type", "请以 image/png 原始请求体发送单页 PNG。")
            return
        raw_length = self.headers.get("Content-Length")
        if raw_length is None or not re.fullmatch(r"[0-9]+", raw_length.strip()):
            self.close_connection = True
            self._error(411, "length_required", "缺少有效的 Content-Length。")
            return
        length = int(raw_length.strip())
        if length <= 0:
            self.close_connection = True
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
            self.close_connection = True
            self._error(400, "invalid_png", "请求体不是有效的 PNG 图片。")
            return
        started = time.perf_counter()
        try:
            result = self.server.engine.recognize(png)
        except Exception as error:
            detail = str(error)[:240].replace("\n", " ").replace(self.server.auth_token, "[REDACTED]")
            self.log_message("OCR failed: %s: %s", type(error).__name__, detail)
            self._error(500, "ocr_failed", "本机 PaddleOCR-VL 识别失败，请查看服务窗口的日志。")
            return
        payload = {"ok": True, "service": SERVICE_NAME, "version": SERVICE_VERSION}
        payload.update(self.server.engine.health())
        payload.update(result)
        payload["elapsed_ms"] = round((time.perf_counter() - started) * 1000, 1)
        self._send_json(200, payload)


def main() -> int:
    parser = argparse.ArgumentParser(description="Tau PaddleOCR-VL-1.8 localhost-only OCR service")
    parser.add_argument("--port", type=int, default=8765, help="public loopback port (default: 8765)")
    parser.add_argument("--prepare-only", action="store_true", help="validate/load runtime and caches, then exit without listening")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("--port must be between 1 and 65535")
    auth_token = os.environ.get("TAU_OCR_AUTH_TOKEN", "")
    if len(auth_token) != 64 or any(ch not in "0123456789abcdef" for ch in auth_token):
        print("无法启动：缺少本次启动的临时访问令牌。请由 Tau 插件启动本机引擎。", file=sys.stderr, flush=True)
        return 2
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass
    print("Starting Tau PaddleOCR-VL-1.8 local service...", flush=True)
    print("检查官方 GGUF 哈希，加载 llama.cpp Vulkan 识别模型与 PP-DocLayoutV4…", flush=True)
    try:
        engine = PaddleVlEngine()
    except Exception as error:
        print("无法启动 PaddleOCR-VL 引擎：%s" % error, file=sys.stderr, flush=True)
        return 1
    if args.prepare_only:
        print("准备完成：Vulkan GPU 校验通过（%s，层 %s），PP-DocLayoutV4 已就绪。" % (engine.gpu_name, engine.gpu_layers), flush=True)
        engine.close()
        return 0
    try:
        server = LocalOcrServer(("127.0.0.1", args.port), engine, auth_token)
    except OSError as error:
        engine.close()
        print("无法监听 127.0.0.1:%d：%s。端口可能已被占用，请关闭旧服务或使用 --port 换一个端口。" % (args.port, error), file=sys.stderr, flush=True)
        return 1
    print("引擎就绪：%s" % engine.label, flush=True)
    print("识别模型在 %s，层 %s；版式分析在 CPU。" % (engine.gpu_name, engine.gpu_layers), flush=True)
    print("仅监听本机回环：http://127.0.0.1:%d/health（Bearer 临时令牌保护）" % args.port, flush=True)
    print("按 Ctrl+C 停止服务。页面只在内存中处理，不写入磁盘。", flush=True)
    try:
        server.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        print("\n正在停止本机 OCR 服务...", flush=True)
    finally:
        server.server_close()
        engine.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
