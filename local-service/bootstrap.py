#!/usr/bin/env python3
r"""Bootstrap the project-private PaddleOCR-VL runtime on Windows x64.

Prerequisite: Python 3.12 x64 available as "py -3.12" or "python" on PATH.
Usage: setup-local-runtime.cmd [--no-warmup]
       .venv\Scripts\python.exe local-service\bootstrap.py check

No administrator rights are needed; every download goes inside this project.
Large-file integrity is checked against hashes published by the upstream repos.
"""
from __future__ import annotations

import hashlib
import os
import platform
import shutil
import subprocess
import sys
import time
import urllib.parse
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODELS = ROOT / "models"
VENDOR = ROOT / "vendor"
LLAMA_DIR = VENDOR / "llama-b13712-vulkan"
LLAMA_ZIP = VENDOR / "llama-b13712-bin-win-vulkan-x64.zip"
LLAMA_URL = "https://github.com/ggml-org/llama.cpp/releases/download/b13712/llama-b13712-bin-win-vulkan-x64.zip"
LLAMA_SHA = "af10159ab94a14ed420f0b47107d6e912bf9385e6729e8991a0d27692c9e865b"
MODELS_INFO = {
    "PaddleOCR-VL-1.8-GGUF.gguf": (935768736, "01583c92c074f87c87b6b79f40097848fdc79c752eb312dd77dfed4af61414ac"),
    "PaddleOCR-VL-1.8-GGUF-mmproj.gguf": (881770560, "7562bdda11508e21e988791409a01b2e65a7e7dd97d8ecd5baec475ec76ab567"),
}
REQUIRED_PACKAGES = {"paddleocr": "3.8.0", "paddlex": "3.8.0", "paddlepaddle": "3.3.1"}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(4 * 1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def curl_download(url: str, output: Path, expected_sha: str, expected_size: int) -> None:
    curl = shutil.which("curl.exe") or shutil.which("curl")
    if not curl:
        raise RuntimeError("Windows 未提供 curl.exe；请启用系统 curl 后重试。")
    output.parent.mkdir(parents=True, exist_ok=True)
    temp = output.with_name(output.name + ".part")
    print(f"下载 {output.name}（{expected_size / 1048576:.1f} MiB）…", flush=True)
    args = [curl, "--ssl-no-revoke", "-fL", "--retry", "8", "--retry-all-errors", "--retry-delay", "2", "--connect-timeout", "20", "--speed-time", "90", "--speed-limit", "5000", "-C", "-", "-o", str(temp), url]
    for attempt in (1, 2):
        subprocess.run(args, check=False)
        if temp.is_file() and temp.stat().st_size == expected_size and sha256(temp) == expected_sha:
            os.replace(temp, output)
            print(f"已校验 {output.name} 的 SHA-256。", flush=True)
            return
        if temp.is_file() and temp.stat().st_size > expected_size:
            temp.unlink()
        if attempt == 1:
            print("下载被中断或校验未通过，清理异常分片后重试一次…", flush=True)
    raise RuntimeError(f"{output.name} 下载失败或 SHA-256 不匹配；请检查网络后重新运行安装脚本，或手动从官方仓库下载到 {output}。")


def has_good_file(path: Path, expected_sha: str, expected_size: int) -> bool:
    return path.is_file() and path.stat().st_size == expected_size and sha256(path) == expected_sha


def venv_python() -> Path:
    return ROOT / ".venv" / "Scripts" / "python.exe"


def environment_ready() -> bool:
    py = venv_python()
    if not py.is_file():
        return False
    probe = subprocess.run([str(py), "-c", "import importlib.metadata as m; expected=" + repr(REQUIRED_PACKAGES) + "; assert all(m.version(k)==v for k,v in expected.items())"], capture_output=True, timeout=25)
    return probe.returncode == 0


def install_python() -> None:
    py = venv_python()
    if not py.is_file():
        print("创建项目私有 Python 3.12 环境 .venv（不写入系统 Python）…", flush=True)
        subprocess.run([sys.executable, "-m", "venv", str(ROOT / ".venv")], check=True)
    if environment_ready():
        print("官方 PaddleOCR 3.8.0 / PaddlePaddle 3.3.1 依赖已安装且版本正确，跳过 pip。", flush=True)
        return
    print("安装锁定版本的官方 PaddleOCR 文档解析依赖（可能需要几分钟）…", flush=True)
    env = dict(os.environ)
    env.setdefault("PIP_INDEX_URL", "https://pypi.tuna.tsinghua.edu.cn/simple")
    lock = ROOT / "local-service" / "requirements.lock.txt"
    subprocess.run([str(py), "-m", "pip", "install", "--disable-pip-version-check", "--no-input", "-r", str(lock)], env=env, check=True)
    if not environment_ready():
        raise RuntimeError("pip 已完成但官方 PaddleOCR 依赖版本检查未通过。")


def install_vulkan_runtime() -> None:
    if all((LLAMA_DIR / name).is_file() for name in ("llama-server.exe", "llama-bench.exe", "ggml-vulkan.dll", "ggml-cpu-zen4.dll")):
        print("Vulkan 运行时文件已存在。", flush=True)
        return
    if not has_good_file(LLAMA_ZIP, LLAMA_SHA, 31192005):
        curl_download(LLAMA_URL, LLAMA_ZIP, LLAMA_SHA, 31192005)
    else:
        print("Vulkan 运行时压缩包 SHA-256 正确。", flush=True)
    print("解压 llama.cpp b13712 到项目 vendor 目录…", flush=True)
    LLAMA_DIR.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(LLAMA_ZIP) as archive:
        base = LLAMA_DIR.resolve()
        for member in archive.infolist():
            destination = (LLAMA_DIR / member.filename).resolve()
            if base not in destination.parents and destination != base:
                raise RuntimeError("压缩包含有越界路径，拒绝解压。")
        archive.extractall(LLAMA_DIR)
    if not (LLAMA_DIR / "llama-server.exe").is_file():
        raise RuntimeError("Vulkan 压缩包解压后缺少 llama-server.exe。")


def install_models() -> None:
    endpoint = os.environ.get("PADDLEOCR_VL_HF_ENDPOINT", "https://hf-mirror.com").rstrip("/")
    print("模型端点：" + endpoint + "（可用环境变量 PADDLEOCR_VL_HF_ENDPOINT 改为 https://huggingface.co）", flush=True)
    for name, (size, expected_sha) in MODELS_INFO.items():
        target = MODELS / name
        if has_good_file(target, expected_sha, size):
            print(f"模型 {name} 大小与 SHA-256 已通过。", flush=True)
            continue
        if target.is_file():
            raise RuntimeError(f"已有文件 {target} 与官方大小或 SHA-256 不一致。为保护数据不自动覆盖，请先手动移走该文件。")
        url = endpoint + "/PaddlePaddle/PaddleOCR-VL-1.8-GGUF/resolve/main/" + urllib.parse.quote(name)
        curl_download(url, target, expected_sha, size)


def main() -> int:
    if len(sys.argv) > 1 and sys.argv[1] == "check":
        py = venv_python()
        doctor = ROOT / "local-service" / "doctor.py"
        exe = str(py) if py.is_file() else sys.executable
        return subprocess.call([exe, str(doctor)])
    if sys.platform != "win32" or platform.machine().lower() not in ("amd64", "x86_64"):
        print("当前安装脚本仅支持 Windows x64。", file=sys.stderr)
        return 2
    if sys.version_info[:2] != (3, 12):
        print("请用 Python 3.12 x64 运行安装脚本（当前 %s）。" % sys.version.split()[0], file=sys.stderr)
        return 2
    if venv_python().resolve() == Path(sys.executable).resolve():
        print("请用系统 Python 3.12 运行安装脚本，不要用脚本正要创建的 .venv 自身。", file=sys.stderr)
        return 2
    no_warmup = "--no-warmup" in sys.argv[1:]
    try:
        install_python()
        install_vulkan_runtime()
        install_models()
        if not no_warmup:
            print("校验 Vulkan GPU 并准备官方 PP-DocLayoutV4 版式模型/字体缓存…", flush=True)
            env = dict(os.environ)
            env["PYTHONUTF8"] = "1"
            env["PYTHONIOENCODING"] = "utf-8"
            subprocess.run([str(venv_python()), str(ROOT / "local-service" / "server.py"), "--prepare-only"], cwd=str(ROOT), env=env, check=True)
    except Exception as error:
        print("安装未完成：" + str(error), file=sys.stderr)
        return 1
    subprocess.run([str(venv_python()), str(ROOT / "local-service" / "register_runtime.py")], cwd=str(ROOT), check=True)
    print("\n安装步骤完成，执行只读自检：", flush=True)
    return subprocess.call([str(venv_python()), str(ROOT / "local-service" / "doctor.py")])


if __name__ == "__main__":
    raise SystemExit(main())
