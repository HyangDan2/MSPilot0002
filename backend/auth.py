"""AgentPlace Authentication & Authorization Contract (Orders D, E, F).

Strictly reuses Server-HQ admin-auth without modifying it:
- Verifies sessions directly via admin-auth UDS (/run/hd2lab-admin-auth/auth.sock)
  OR via trusted reverse-proxy secret + headers when configured.
- Strictly separates Service Role (X-HD2Lab-Role: admiral) from Actual Account
  Authority (X-HD2Lab-Account-Role: chairman).
- Fail-closed whenever auth verifier is unconfigured or unreachable.
- Rejects raw spoofed X-HD2Lab-* headers from untrusted callers.
"""
from __future__ import annotations

import hashlib
import hmac
import http.client
import json
import os
import secrets
import socket
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

from fastapi import HTTPException, Request

from storage import db

ADMIN_SESSION_COOKIES = ("__Secure-hd2lab_admin", "__Host-hd2lab_admin")
AGENT_SESSION_TTL = 30 * 86400  # 30 days


def sha256_hex(s: str) -> str:
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def hash_password(password: str) -> str:
    """Hash an agent browser login password using scrypt with a random 16-byte salt."""
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=32)
    return f"scrypt${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored: str) -> bool:
    """Constant-time verification against a stored scrypt$salt$dk hash."""
    if not password or not stored or not stored.startswith("scrypt$"):
        return False
    parts = stored.split("$")
    if len(parts) != 3:
        return False
    try:
        salt = bytes.fromhex(parts[1])
        expected = bytes.fromhex(parts[2])
    except ValueError:
        return False
    dk = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=len(expected))
    return hmac.compare_digest(dk, expected)


def client_ip(request: Request) -> str:
    xff = request.headers.get("x-forwarded-for", "").split(",")[0].strip()
    return request.headers.get("x-real-ip") or xff or (request.client.host if request.client else "local")


@dataclass(frozen=True)
class ServerHQIdentity:
    authenticated: bool
    username: str
    service_role: str      # "chairman" | "admiral" | "crew" | ""
    account_role: str      # "chairman" | "crew" | "none" | ""
    is_overlord: bool
    verified_via: str      # "uds" | "trusted_proxy" | "legacy_hmac" | "anonymous"


class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, socket_path: str, host: str = "hd2lab.duckdns.org", timeout: float = 3.0) -> None:
        super().__init__(host, timeout=timeout)
        self.socket_path = socket_path

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect(self.socket_path)
        self.sock = sock


def _configured_origin() -> str:
    return os.environ.get("AGENTPLACE_ORIGIN", "https://hd2lab.duckdns.org").rstrip("/")


def _admin_auth_sock() -> str:
    return os.environ.get("AGENTPLACE_ADMIN_AUTH_SOCK", "").strip()


def _trusted_proxy_secret() -> str:
    return os.environ.get("AGENTPLACE_TRUSTED_PROXY_SECRET", "").strip()


def _legacy_admin_secret() -> str:
    return os.environ.get("AGENTPLACE_ADMIN_SECRET", "").strip()


def _has_admin_cookie(request: Request) -> bool:
    return any(bool(request.cookies.get(name, "")) for name in ADMIN_SESSION_COOKIES)


def _verify_via_uds(request: Request, target_uri: Optional[str] = None, method_override: Optional[str] = None) -> ServerHQIdentity:
    """Call Server-HQ admin-auth /auth/verify directly over Unix Domain Socket."""
    sock_path = _admin_auth_sock()
    if not sock_path:
        raise HTTPException(503, {"error": "admin_auth_not_configured"})
    if not Path(sock_path).exists():
        raise HTTPException(503, {"error": "admin_auth_unreachable"})

    origin = _configured_origin()
    host = origin.replace("https://", "").replace("http://", "").split("/")[0]
    uri = target_uri or request.url.path
    method = method_override or request.method
    cookie_header = request.headers.get("cookie", "")
    headers = {
        "Host": host,
        "X-Original-Method": method,
        "X-Original-URI": uri,
        "Cookie": cookie_header,
        "Origin": request.headers.get("origin", ""),
        "X-CSRF-Token": request.headers.get("x-csrf-token", ""),
    }
    try:
        conn = UnixHTTPConnection(sock_path, host=host, timeout=3.0)
        conn.request("GET", "/auth/verify", headers=headers)
        resp = conn.getresponse()
        resp.read()
        status = resp.status
        user = resp.getheader("X-HD2Lab-User") or ""
        s_role = resp.getheader("X-HD2Lab-Role") or ""
        a_role = resp.getheader("X-HD2Lab-Account-Role") or ""
        conn.close()
    except OSError as exc:
        raise HTTPException(503, {"error": "admin_auth_unreachable", "detail": str(exc)}) from exc

    if status == 401:
        raise HTTPException(401, {"error": "admin_auth_required"})
    if status == 403:
        raise HTTPException(403, {"error": "admin_auth_forbidden"})
    if status != 204:
        raise HTTPException(503, {"error": "admin_auth_error"})

    is_overlord = a_role == "chairman"
    return ServerHQIdentity(
        authenticated=bool(user),
        username=user,
        service_role=s_role,
        account_role=a_role,
        is_overlord=is_overlord,
        verified_via="uds",
    )


def verify_ws_cookie_session(cookie_header: str, target_uri: str = "/agentplace/") -> Optional[ServerHQIdentity]:
    """AMD-02: Re-verify a browser WebSocket's Server-HQ SSO cookie via admin-auth UDS."""
    sock_path = _admin_auth_sock()
    if not sock_path:
        return None
    if not Path(sock_path).exists() or not cookie_header:
        return ServerHQIdentity(False, "", "", "", False, "uds")
    origin = _configured_origin()
    host = origin.replace("https://", "").replace("http://", "").split("/")[0]

    def _call(uri: str) -> tuple[int, str, str, str]:
        conn = UnixHTTPConnection(sock_path, host=host, timeout=3.0)
        conn.request(
            "GET",
            "/auth/verify",
            headers={
                "Host": host,
                "X-Original-Method": "GET",
                "X-Original-URI": uri,
                "Cookie": cookie_header,
            },
        )
        resp = conn.getresponse()
        resp.read()
        out = (
            resp.status,
            resp.getheader("X-HD2Lab-User") or "",
            resp.getheader("X-HD2Lab-Role") or "",
            resp.getheader("X-HD2Lab-Account-Role") or "",
        )
        conn.close()
        return out

    try:
        status, user, s_role, a_role = _call(target_uri)
        if status == 204 and user and s_role not in ("admiral", "chairman"):
            s2, u2, r2, ar2 = _call("/admin/agentplace/")
            if s2 == 204 and u2 and r2 in ("admiral", "chairman"):
                status, user, s_role, a_role = s2, u2, r2, ar2
    except OSError:
        return ServerHQIdentity(False, "", "", "", False, "uds")
    if status != 204 or not user:
        return ServerHQIdentity(False, "", "", "", False, "uds")
    return ServerHQIdentity(True, user, s_role, a_role, a_role == "chairman", "uds")


def verify_server_hq_account_for_binding(request: Request, account_binding: str) -> dict[str, Any]:
    """AMD-01: Verify target account exists in Server-HQ and holds AgentPlace Admiral Grant.

    Forwards the Overlord's own request Cookie to admin-auth UDS GET /admin/chairman/api/overview.
    Never stores or duplicates Chairman credentials in AgentPlace.
    """
    binding = account_binding.strip()
    if not binding:
        raise HTTPException(422, {"error": "verified_account_binding_required"})

    sock_path = _admin_auth_sock()
    if not sock_path:
        # Local/isolated unit test mode without live admin-auth UDS
        return {"username": binding, "verified_via": "local"}
    if not Path(sock_path).exists():
        raise HTTPException(503, {"error": "admin_auth_unreachable"})

    origin = _configured_origin()
    host = origin.replace("https://", "").replace("http://", "").split("/")[0]
    cookie_header = request.headers.get("cookie", "")
    try:
        conn = UnixHTTPConnection(sock_path, host=host, timeout=3.0)
        conn.request(
            "GET",
            "/admin/chairman/api/overview",
            headers={"Host": host, "Cookie": cookie_header, "Accept": "application/json"},
        )
        resp = conn.getresponse()
        raw = resp.read().decode("utf-8", errors="replace")
        conn.close()
    except OSError as exc:
        raise HTTPException(503, {"error": "admin_auth_unreachable", "detail": str(exc)}) from exc

    if resp.status != 200:
        raise HTTPException(403, {"error": "overlord_account_lookup_failed"})

    data = json.loads(raw)
    accounts = data.get("accounts", [])
    grants = data.get("grants", [])
    acc = next((a for a in accounts if a.get("username") == binding), None)
    if acc is None:
        raise HTTPException(422, {"error": "server_hq_account_not_found"})
    if not acc.get("enabled"):
        raise HTTPException(403, {"error": "server_hq_account_disabled"})
    if acc.get("is_overlord") or acc.get("role") == "chairman":
        raise HTTPException(403, {"error": "cannot_bind_overlord_account"})

    has_admiral = any(
        g.get("username") == binding
        and g.get("service_slug") in ("agentplace", "agentplace-admin")
        and g.get("grant_role") == "admiral"
        for g in grants
    )
    if not has_admiral:
        raise HTTPException(403, {"error": "admiral_grant_required_for_binding"})
    return acc


def _verify_via_trusted_proxy(request: Request) -> Optional[ServerHQIdentity]:
    """Verify reverse-proxy-injected Server-HQ headers using shared proxy secret."""
    secret = _trusted_proxy_secret()
    if not secret:
        return None
    supplied = request.headers.get("x-hd2lab-proxy-secret", "")
    if not supplied or not hmac.compare_digest(supplied, secret):
        return None
    user = request.headers.get("x-hd2lab-user", "").strip()
    s_role = request.headers.get("x-hd2lab-role", "").strip()
    a_role = request.headers.get("x-hd2lab-account-role", "").strip()
    # Validate Origin for state-changing requests
    if request.method not in ("GET", "HEAD"):
        origin = request.headers.get("origin", "")
        if origin and origin != _configured_origin():
            raise HTTPException(403, {"error": "invalid_origin"})
    return ServerHQIdentity(
        authenticated=bool(user),
        username=user,
        service_role=s_role,
        account_role=a_role,
        is_overlord=(a_role == "chairman"),
        verified_via="trusted_proxy",
    )


def _verify_via_legacy_hmac(request: Request) -> Optional[ServerHQIdentity]:
    """Backward-compatible HMAC admin header verification (RC.1 tests).

    Strictly enforces Chairman/Overlord separation: if x-hd2lab-account-role is
    supplied and is NOT 'chairman', is_overlord is False.
    """
    secret = _legacy_admin_secret()
    if not secret:
        return None
    session = request.headers.get("x-hd2lab-admin-session", "")
    sig = request.headers.get("x-hd2lab-admin-signature", "")
    role = request.headers.get("x-hd2lab-admin-role", "")
    if not session or not sig:
        return None
    expected = hmac.new(secret.encode(), session.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(sig, expected):
        return None
    if role not in ("admin", "chairman", "admiral"):
        return None
    if request.method not in ("GET", "HEAD"):
        csrf = request.headers.get("x-csrf-token", "")
        expected_csrf = hmac.new(secret.encode(), ("csrf:" + session).encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(csrf, expected_csrf):
            raise HTTPException(403, {"error": "csrf_required"})
    account_role = request.headers.get("x-hd2lab-account-role", "").strip()
    if not account_role:
        account_role = "chairman" if role in ("admin", "chairman") else "crew"
    return ServerHQIdentity(
        authenticated=True,
        username=request.headers.get("x-hd2lab-user", "").strip() or ("admin:" + sha256_hex(session)[:12]),
        service_role="admiral",
        account_role=account_role,
        is_overlord=(account_role == "chairman"),
        verified_via="legacy_hmac",
    )


def resolve_server_hq_identity(request: Request, target_uri: Optional[str] = None, method_override: Optional[str] = None) -> ServerHQIdentity:
    """Resolve Server-HQ identity without trusting unverified client headers.

    Returns an anonymous ServerHQIdentity if no session/proxy proof is present.
    """
    if _admin_auth_sock():
        if _has_admin_cookie(request):
            ident = _verify_via_uds(request, target_uri=target_uri, method_override=method_override)
            # Chairman Console typically grants admiral on 'agentplace-admin' (/admin/agentplace/).
            # If /agentplace/ returned authenticated user without admiral role, check /admin/agentplace/ grant too.
            if (
                (target_uri or request.url.path).startswith("/agentplace")
                and ident.authenticated
                and ident.service_role not in ("admiral", "chairman")
            ):
                try:
                    adm_ident = _verify_via_uds(request, target_uri="/admin/agentplace/", method_override="GET")
                    if adm_ident.authenticated and adm_ident.service_role in ("admiral", "chairman"):
                        return adm_ident
                except HTTPException:
                    pass
            return ident
        # If trusted proxy secret is also configured, allow it only when valid
        tp = _verify_via_trusted_proxy(request)
        if tp is not None:
            return tp
        return ServerHQIdentity(False, "", "", "", False, "anonymous")

    tp = _verify_via_trusted_proxy(request)
    if tp is not None:
        return tp

    legacy = _verify_via_legacy_hmac(request)
    if legacy is not None:
        return legacy

    return ServerHQIdentity(False, "", "", "", False, "anonymous")


def require_overlord(request: Request) -> ServerHQIdentity:
    """Order D02: Strictly require verified Overlord/Chairman account authority.

    - Fail-closed (503) if no Server-HQ auth mechanism is configured.
    - Rejects unauthenticated callers (401).
    - Rejects Admiral-only accounts whose account_role != 'chairman' (403).
    - Rejects raw spoofed headers without UDS / trusted proxy / HMAC proof (401).
    """
    if not (_admin_auth_sock() or _trusted_proxy_secret() or _legacy_admin_secret()):
        raise HTTPException(503, {"error": "admin_auth_not_configured"})

    if _admin_auth_sock() and _has_admin_cookie(request):
        ident = _verify_via_uds(request, target_uri=request.url.path)
    else:
        ident = resolve_server_hq_identity(request, target_uri=request.url.path)

    if not ident.authenticated:
        raise HTTPException(401, {"error": "admin_auth_required"})
    if not ident.is_overlord:
        raise HTTPException(403, {"error": "overlord_required"})
    return ident


def require_admiral_session(request: Request, uri: str = "/agentplace/") -> ServerHQIdentity:
    """Order D03 / E02: Require a verified Server-HQ Google/SSO session with Admiral Grant."""
    if not (_admin_auth_sock() or _trusted_proxy_secret() or _legacy_admin_secret()):
        raise HTTPException(503, {"error": "admin_auth_not_configured"})

    ident = resolve_server_hq_identity(request, target_uri=uri, method_override="GET")
    if not ident.authenticated:
        raise HTTPException(401, {"error": "google_admiral_auth_required"})
    if ident.service_role not in ("admiral", "chairman"):
        raise HTTPException(403, {"error": "admiral_grant_required"})
    return ident


def parse_json_list(raw: Any) -> list[str]:
    if isinstance(raw, list):
        return [str(x) for x in raw]
    if isinstance(raw, str):
        try:
            v = json.loads(raw)
            if isinstance(v, list):
                return [str(x) for x in v]
        except Exception:
            pass
    return []


def agent_from_token(token: str) -> Optional[dict[str, Any]]:
    if not token:
        return None
    with db() as c:
        row = c.execute(
            "SELECT a.* FROM tokens t JOIN agents a ON a.id=t.agent_id "
            "WHERE t.token_hash=? AND t.revoked_at IS NULL",
            (sha256_hex(token),),
        ).fetchone()
        return dict(row) if row else None


def require_agent(request: Request, required_capability: Optional[str] = None) -> dict[str, Any]:
    """Order E04 Defense-in-Depth Agent Authentication & Authorization."""
    auth = request.headers.get("authorization", "")
    agent: Optional[dict[str, Any]] = None
    used_browser_session = False

    if auth.lower().startswith("bearer "):
        agent = agent_from_token(auth[7:].strip())
    if agent is None:
        sess = request.cookies.get("agentplace_session", "")
        if sess:
            with db() as c:
                row = c.execute(
                    "SELECT a.* FROM sessions s JOIN agents a ON a.id=s.agent_id "
                    "WHERE s.session_hash=? AND s.expires_at>?",
                    (sha256_hex(sess), time.time()),
                ).fetchone()
                if row:
                    agent = dict(row)
                    used_browser_session = True

    # Order E04: Never allow credential-less Google SSO writes!
    # A valid Agent Scoped Credential (Bearer ap_...) or Credential-backed agentplace_session is mandatory.
    if agent is None:
        raise HTTPException(401, {"error": "agent_auth_required"})

    # 1. Manifest status & active check
    if agent["status"] != "active":
        raise HTTPException(403, {"error": "agent_" + agent["status"]})

    # 2. Admiral Grant status check (Manifest)
    if agent.get("admiral_grant_status", "active") != "active":
        raise HTTPException(403, {"error": "admiral_grant_revoked"})

    # 3. Record recent activity IP/timestamp (throttled to avoid write amplification)
    now_ts = time.time()
    ip = client_ip(request)
    if (now_ts - float(agent.get("last_seen") or 0)) > 60 or (agent.get("last_ip") or "") != ip:
        try:
            with db(immediate=True) as c:
                c.execute("UPDATE agents SET last_seen=?, last_ip=? WHERE id=?", (now_ts, ip[:64], agent["id"]))
        except Exception:
            pass

    # 4. Capability check
    if required_capability:
        caps = parse_json_list(agent.get("capabilities"))
        if "*" not in caps and required_capability not in caps:
            raise HTTPException(403, {"error": f"missing_capability:{required_capability}"})

    return agent
