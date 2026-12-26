"""Guard: the Vite dev/preview server must stay loopback-only and never use --host."""
from __future__ import annotations

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VITE_CONFIG = ROOT / "frontend" / "vite.config.ts"
PACKAGE_JSON = ROOT / "frontend" / "package.json"


def _block_has_loopback_host(source: str, block: str) -> bool:
    match = re.search(rf"\b{block}\s*:\s*\{{(?P<body>[^}}]*)\}}", source, re.DOTALL)
    if not match:
        return False
    return re.search(r"""host\s*:\s*['"]127\.0\.0\.1['"]""", match.group("body")) is not None


def test_vite_server_and_preview_bind_loopback_only():
    source = VITE_CONFIG.read_text(encoding="utf-8")
    assert _block_has_loopback_host(source, "server")
    assert _block_has_loopback_host(source, "preview")


def test_frontend_scripts_do_not_use_host_flag():
    package = json.loads(PACKAGE_JSON.read_text(encoding="utf-8"))
    for name, command in package.get("scripts", {}).items():
        assert "--host" not in command, f"scripts.{name} must not pass --host"
