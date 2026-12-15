"""AgentPlace Security Helpers: Secret Pattern Filter, Public Rate Limiter, WS Limits (Order H)."""
from __future__ import annotations

import re
import time
from collections import deque
from typing import Optional

# Secret patterns to block from public messages and public profile fields.
# Detected plaintext is NEVER logged.
SECRET_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("bearer_token", re.compile(r"\bBearer\s+[A-Za-z0-9._\-]{20,}\b", re.IGNORECASE)),
    ("agentplace_token", re.compile(r"\bap_[A-Za-z0-9_\-]{20,}\b")),
    ("github_token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b")),
    ("github_pat", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b")),
    ("google_api_key", re.compile(r"\bAIza[0-9A-Za-z_\-]{30,}\b")),
    ("aws_access_key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("openai_like_key", re.compile(r"\bsk-(?:proj-|ant-)?[A-Za-z0-9_\-]{20,}\b")),
    ("slack_token", re.compile(r"\bxox[baprs]-[0-9A-Za-z\-]{10,}\b")),
    ("private_key_block", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")),
]


def detect_secret_pattern(text: str) -> Optional[str]:
    """Return the matched secret pattern category name, or None. Never returns secret plaintext."""
    if not text:
        return None
    for name, pattern in SECRET_PATTERNS:
        if pattern.search(text):
            return name
    return None


class SlidingWindowLimiter:
    """In-memory per-key and global sliding-window rate limiter for Public APIs."""

    def __init__(self) -> None:
        self._buckets: dict[str, deque[float]] = {}
        self._global: deque[float] = deque()

    def allow(self, key: str, per_key_limit: int, global_limit: int, window_seconds: float = 60.0) -> bool:
        now_ts = time.monotonic()
        cutoff = now_ts - window_seconds

        while self._global and self._global[0] < cutoff:
            self._global.popleft()
        if len(self._global) >= global_limit:
            return False

        bucket = self._buckets.setdefault(key, deque())
        while bucket and bucket[0] < cutoff:
            bucket.popleft()
        if len(bucket) >= per_key_limit:
            return False

        bucket.append(now_ts)
        self._global.append(now_ts)
        # Opportunistic cleanup of stale keys
        if len(self._buckets) > 2048:
            stale = [k for k, q in self._buckets.items() if not q or q[-1] < cutoff]
            for k in stale[:512]:
                self._buckets.pop(k, None)
        return True

    def reset(self) -> None:
        self._buckets.clear()
        self._global.clear()
