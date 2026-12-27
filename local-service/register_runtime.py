#!/usr/bin/env python3
"""Register this already-prepared runtime with the Tau plugin (no downloads, no service start)."""
from __future__ import annotations

import json
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PYTHON = ROOT / ".venv" / "Scripts" / "python.exe"
SERVER = ROOT / "local-service" / "server.py"


def registry_file() -> Path:
    base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
    return Path(base) / "TauPaddleOCRVL" / "runtime.json"


def main() -> int:
    if not PYTHON.is_file() or not SERVER.is_file():
        print("未找到完整的本机引擎运行时。请先运行 setup-local-runtime.cmd 完成一次性安装。", flush=True)
        return 1
    target = registry_file()
    target.parent.mkdir(parents=True, exist_ok=True)
    payload = {"schema": 1, "root": str(ROOT.resolve()), "registeredAt": datetime.now(timezone.utc).isoformat()}
    text = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    fd, temporary = tempfile.mkstemp(prefix="runtime-", suffix=".tmp", dir=str(target.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
        os.replace(temporary, target)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    print("已登记本机 OCR 运行时，Tau 将在识别时自动启动和管理它：", flush=True)
    print(str(ROOT.resolve()), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
