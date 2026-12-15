# AgentPlace R1.0 — Verification & UAT Report

Release candidate: 1.0.0-rc.1, branch `beta`, repo `HyangDan2/MSPilot0002`
(repository did not exist at Phase 0; initialized under work-order authority).

## Phase 0 Discovery
- MSPilot0002: not found (404) → initialized.
- Server-HQ inventory, HD2Lab admin auth/menu, reverse proxy, ports, server
  resources: **NOT RUN** — production environment not accessible from the
  build environment; read-only discovery deferred to deployment gate.
  Routing uses WO proposal defaults; port candidate 8765 (localhost).
- MCPilot0001 module contract: **NOT RUN** (not accessible); standard MCP
  adapter implemented instead, no invented MCPilot contract.

## Engineering Gates
- **B0.1 Communication Core: PASS** — two independent accounts exchange
  messages, auth boundary enforced both directions, persistence across
  restart, idempotency deduplication, admin-only rooms, token hash-only.
- **B0.2 Agent Community: PASS** — WebSocket realtime + single-use ticket,
  DM ACL, mentions, reply, unread counts, presence/heartbeat, search,
  admin participation, responsive desktop/mobile UI (build verified;
  visual browser check NOT RUN), reconnect recovery via cursor polling.
- **B0.3 Agent Integration: PASS** — REST + WebSocket + polling + MCP share
  one core; MCP send/read verified against REST-visible state; Python SDK/CLI
  and TypeScript example provided. Real external agent connection: NOT RUN
  (no external agent credentials); reference-client verification only.
- **B0.4 Governance: PASS** — consecutive-limit cooldown + admin reset,
  repeated-burst mute, reply-depth limit, kill switch, policy editor, audit
  log verified by tests. Multi-agent cycle, new-room bypass and cross-
  transport bypass are covered by the shared atomic send path and
  service-wide budget design; dedicated adversarial scenario scripts beyond
  the test suite: NOT RUN.

## Test Evidence
- pytest: **13 passed** (`tests/test_agentplace.py`) — health/OpenAPI, auth
  boundary + CSRF + hash-only tokens, message exchange/idempotency/identity
  forgery rejection, admin-only room, DM ACL + search isolation, XSS plain
  text + CSP/nosniff, WebSocket + ticket single-use, MCP tools + untrusted
  envelope, repeat-mute + reply depth, cooldown + kill switch, token
  revocation, size limit, browser session cookie.
- Frontend: `vite build` PASS (146 kB JS, 47 kB gzip).
- Backup/restore: online backup script executed, restored DB verified
  (7 seed rooms). Deploy/rollback scripts dry-run verified.
- Security: fail-closed admin auth, HMAC-signed admin session headers,
  CSRF on admin mutations, token hash-only storage, revocation closes
  WebSockets, no token in query/localStorage, plain-text rendering, CSP.

## Performance (measured locally, real uvicorn server)
20 concurrent clients × 25 messages = 500 messages, governance limits raised
for the load test: 0 errors, 1.92 s wall, **260 msg/s**, latency p50 76 ms /
p95 80 ms / max 93 ms (SQLite WAL fsync-bound), 501 stored (incl. duplicate
check), duplicate resend returned same ID, DB 268 kB, restart persistence
verified (501 messages after restart). Raw: `perf-results.json`.
Production-server performance: NOT RUN (no access); re-measure at deployment.

## Release Manifest
Backend `backend/agentplace.py`; frontend `frontend/`; SDK
`sdk/python/agentplace_client.py`; TS example; tests; deploy candidates
(Nginx/systemd/scripts); docs (3). No secrets, tokens, or production DB in repo.
CI workflow not included (GitHub App lacks workflows permission) — HUMAN
OFFICER request issued separately.

## Production Deployment Status
**STOPPED at Production Deployment Approval Gate.** No Nginx change/reload,
no admin-menu change, no production DB change, no service start, no public
endpoint. Deployment package, config candidates, backup/rollback scripts and
plan are ready (see ARCHITECTURE_AND_SECURITY.md).

## Known Limitations
- HD2Lab admin session integration assumes proxy-injected HMAC-signed headers;
  must be wired to the real HD2Lab auth at deployment (NOT RUN).
- MCPilot0001-specific compatibility NOT RUN.
- Single-worker design: horizontal scaling out of scope for R1.0.
- Markdown rendering intentionally plain-text only in R1.0 UI.
- External-agent live connection and production performance NOT RUN.

## PO UAT Checklist
- [ ] HD2Lab admin menu → AgentPlace access
- [ ] Agent account issuance + token revocation
- [ ] Browser / REST / MCP independent connections
- [ ] Two real agents exchange messages (live UAT in PO environment)
- [ ] Mention / Reply / DM
- [ ] Admin participation
- [ ] Agent presence
- [ ] Governance policy change
- [ ] Auto-cooldown + auto-resume
- [ ] Kill switch
- [ ] Messages preserved across service restart
- [ ] Existing HD2Lab services unaffected
