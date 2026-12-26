#!/usr/bin/env python3
r"""Read-only installation check for the Tau PaddleOCR-VL local runtime.

Run with the project's .venv Python for full dependency checks:
    .venv\Scripts\python.exe local-service\doctor.py
Exit code 0 means all required installed pieces are present. It never starts
the OCR server, downloads anything, edits files, or sends an image anywhere.
"""
from __future__ import annotations

import hashlib
import importlib.metadata
import json
import os
import re
import subprocess
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODELS = ROOT / "models"
VENDOR = ROOT / "vendor" / "llama-b13712-vulkan"
EXPECTED_FILES = {
    "PaddleOCR-VL-1.8-GGUF.gguf": (935768736, "01583c92c074f87c87b6b79f40097848fdc79c752eb312dd77dfed4af61414ac"),
    "PaddleOCR-VL-1.8-GGUF-mmproj.gguf": (881770560, "7562bdda11508e21e988791409a01b2e65a7e7dd97d8ecd5baec475ec76ab567"),
    "PP-DocLayoutV4/inference.pdiparams": (None, None),
    "PP-DocLayoutV4/inference.yml": (None, None),
    "PP-DocLayoutV4/inference.json": (None, None),
}
PACKAGES = {"paddleocr": "3.8.0", "paddlex": "3.8.0", "paddlepaddle": "3.3.1"}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(4 * 1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main() -> int:
    results: list[tuple[str, str]] = []
    failures = 0

    def report(level: str, message: str) -> None:
        nonlocal failures
        if level == "FAIL":
            failures += 1
        results.append((level, message))
        print(f"[{level}] {message}", flush=True)

    print("Tau PaddleOCR-VL-1.8 本机运行时自检（只读，不启动服务）\n", flush=True)
    if sys.platform != "win32" or sys.maxsize <= 2**32:
        report("FAIL", "本方案目前只支持 Windows x64；其它平台未验证。")
    else:
        report("OK", "Windows x64")

    venv_python = ROOT / ".venv" / "Scripts" / "python.exe"
    if venv_python.is_file():
        report("OK", "项目私有环境 .venv 已存在")
    else:
        report("FAIL", "缺少 .venv；请以管理员身份不需要，直接运行 setup-local-runtime.cmd。")
    if Path(sys.executable).resolve() == venv_python.resolve():
        report("OK", f"使用 .venv Python {sys.version.split()[0]}")
    else:
        report("WARN", "当前不是用项目 .venv 的 Python 运行；建议运行 check-local-runtime.cmd 获取完整依赖检查。")
    for package, expected in PACKAGES.items():
        try:
            actual = importlib.metadata.version(package)
            if actual == expected:
                report("OK", f"Python 包 {package} == {expected}")
            else:
                report("FAIL", f"{package} 版本为 {actual}，需要 {expected}。")
        except importlib.metadata.PackageNotFoundError:
            report("FAIL", f"当前 Python 找不到 {package} == {expected}。")

    if (VENDOR / "llama-server.exe").is_file() and (VENDOR / "ggml-vulkan.dll").is_file() and (VENDOR / "ggml-cpu-zen4.dll").is_file():
        report("OK", "llama.cpp b13712 Vulkan 运行时文件存在")
    else:
        report("FAIL", "vendor/llama-b13712-vulkan 不完整；重新运行 setup-local-runtime.cmd。")
    bench = VENDOR / "llama-bench.exe"
    if bench.is_file():
        try:
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            probe = subprocess.run([str(bench), "--list-devices"], cwd=str(VENDOR), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30, creationflags=flags)
            devices = [line.strip() for line in (probe.stdout + "\n" + probe.stderr).splitlines() if re.search(r"Vulkan\d+\s*:", line)]
            if probe.returncode == 0 and devices:
                for device in devices[:3]:
                    report("OK", "可用计算设备 " + re.sub(r"\s+", " ", device))
                gpu = next((d for d in devices if "Radeon 780M" in d), "")
                if gpu:
                    report("OK", "目标核显 AMD Radeon 780M 可见")
                else:
                    report("WARN", "可见 Vulkan 设备不是本机验证过的 Radeon 780M；0.9B 推理需实际验证显存与速度。")
            else:
                report("FAIL", "llama.cpp 未发现可用 Vulkan GPU；请更新显卡驱动，不能声称 GPU 可用。")
        except Exception as error:
            report("FAIL", f"无法列出 Vulkan 设备：{type(error).__name__}: {error}")
    else:
        report("FAIL", "缺少 llama-bench.exe，无法检查 Vulkan 设备。")

    for name, (expected_size, expected_sha) in EXPECTED_FILES.items():
        path = (MODELS / name) if name.endswith(".gguf") else (MODELS / "paddlex" / "official_models" / name)
        label = name if name.endswith(".gguf") else "PP-DocLayoutV4/" + path.name
        if not path.is_file():
            report("FAIL", f"缺少 {label}；{ '重新运行 setup-local-runtime.cmd。' if name.endswith('.gguf') else '首次运行 start-local-ocr.cmd（需要联网下载版式模型），或重新运行安装脚本。'}")
            continue
        if expected_size is not None and path.stat().st_size != expected_size:
            report("FAIL", f"{label} 大小不符：{path.stat().st_size}，应为 {expected_size}。")
            continue
        if expected_sha is not None:
            actual_sha = sha256(path)
            if actual_sha != expected_sha:
                report("FAIL", f"{label} SHA-256 不符，拒绝使用。")
                continue
            report("OK", f"{label} 大小与官方 SHA-256 一致")
        else:
            report("OK", f"{label} 存在（{path.stat().st_size} 字节）")

    url = os.environ.get("LOCAL_OCR_URL", "http://127.0.0.1:8765")
    try:
        with urllib.request.urlopen(url.rstrip("/") + "/health", timeout=1.5) as reply:
            health = json.loads(reply.read())
        if health.get("ok") is True and health.get("service") == "tau-paddleocr-vl-local":
            print(f"[INFO] 本机服务已在 {url} 运行：{health.get('gpu')}，层 {health.get('gpu_layers')}；版式分析在 CPU。")
            if health.get("backend") != "llama-cpp-server" or health.get("gpu_layers") != "19/19":
                report("FAIL", "正在运行的服务未报告完整的 Vulkan 识别模型卸载。")
            else:
                report("OK", "正在运行的服务报告 Vulkan 识别模型 19/19 层")
        else:
            report("WARN", f"{url} 有 HTTP 响应但不是本项目的 PaddleOCR-VL 服务。")
    except Exception:
        print(f"[INFO] 本机服务目前未运行（{url}）。这是正常的：需要时运行 start-local-ocr.cmd。")

    print("\n结果：", end="", flush=True)
    if failures:
        print(f"未就绪，有 {failures} 项需要处理。缺少组件时运行 setup-local-runtime.cmd，然后查看上面的提示。")
        return 1
    print("本机运行时文件完整，可启动 start-local-ocr.cmd。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
