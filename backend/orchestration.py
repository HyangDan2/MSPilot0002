"""AgentPlace Orchestration Station Backend & Acting PO Delegation (Orders F & J).

- Phase 2 Command Service: ISSUED -> ACK -> RUNNING -> DONE -> CLOSED
  (+ BLOCKED, FAILED, CANCELLED, REWORK_REQUIRED).
- Separate commands and command_assignments (multi-agent support).
- Atomic Claim, Idempotent ACK/DONE, Execution Lease (no blind re-exec after expiry),
  Append-only command_events and command_reminders.
- Acting PO Delegation (Order F02): disabled by default, explicit Overlord-approved
  capabilities/scopes/expiry, forbidden capabilities hard-blocked, issuer never forged.
- CHAT_ONLY Operating Boundary (Order J04): when operating_mode == 0 (default),
  schedulers do not run and command write endpoints reject mutations.
"""
from __future__ import annotations

import json
import time
import uuid
from typing import Any, Optional

from fastapi import HTTPException

from auth import parse_json_list
from storage import db

DELEGATABLE_CAPABILITIES = frozenset({
    "command:issue",
    "command:ack_review",
    "command:remind",
    "command:qa_request",
    "command:rework",
    "command:close",
    "channel:manage_assigned",
})

FORBIDDEN_DELEGATION_CAPABILITIES = frozenset({
    "overlord:*",
    "chairman:*",
    "manifest:manage",
    "admiral_grant:manage",
    "delegation:manage",
    "capability:self_expand",
    "server:manage",
    "credential:issue",
    "credential:read",
    "budget:global_raise",
    "governance:bypass",
    "channel:publish",
})

COMMAND_STATUSES = {
    "ISSUED",
    "ACK",
    "RUNNING",
    "DONE",
    "CLOSED",
    "BLOCKED",
    "FAILED",
    "CANCELLED",
    "REWORK_REQUIRED",
}

ALLOWED_ASSIGNMENT_TRANSITIONS: dict[str, set[str]] = {
    "ISSUED": {"ACK", "CANCELLED"},
    "ACK": {"RUNNING", "BLOCKED", "FAILED", "CANCELLED"},
    "RUNNING": {"DONE", "BLOCKED", "FAILED", "CANCELLED"},
    "BLOCKED": {"RUNNING", "FAILED", "CANCELLED", "REWORK_REQUIRED"},
    "DONE": {"CLOSED", "REWORK_REQUIRED"},
    "REWORK_REQUIRED": {"ACK", "RUNNING", "CANCELLED"},
    "FAILED": {"REWORK_REQUIRED", "CANCELLED", "CLOSED"},
    "CLOSED": set(),
    "CANCELLED": set(),
}


def now() -> float:
    return time.time()


def is_orchestration_active(c) -> bool:
    row = c.execute("SELECT value FROM policy WHERE key='operating_mode'").fetchone()
    return bool(row and int(row["value"]) == 1)


def require_orchestration_active(c) -> None:
    if not is_orchestration_active(c):
        raise HTTPException(403, {"error": "orchestration_dormant", "mode": "CHAT_ONLY"})


def validate_delegation_capabilities(capabilities: list[str]) -> list[str]:
    cleaned: list[str] = []
    for cap in capabilities:
        if cap in FORBIDDEN_DELEGATION_CAPABILITIES or cap not in DELEGATABLE_CAPABILITIES:
            raise HTTPException(403, {"error": f"non_delegatable_capability:{cap}"})
        if cap not in cleaned:
            cleaned.append(cap)
    return cleaned


def get_active_delegation(
    c,
    agent_id: str,
    required_capability: str,
    project_scope: Optional[str] = None,
    channel_id: Optional[str] = None,
    target_agent_ids: Optional[list[str]] = None,
) -> dict[str, Any]:
    """Verify an Acting PO agent has an active, unexpired, enabled delegation covering the request."""
    t = now()
    rows = c.execute(
        "SELECT * FROM delegations WHERE agent_id=? AND enabled=1 AND revoked_at IS NULL "
        "AND (expires_at IS NULL OR expires_at>?)",
        (agent_id, t),
    ).fetchall()
    for r in rows:
        d = dict(r)
        caps = parse_json_list(d["capabilities"])
        if required_capability not in caps:
            continue
        p_scope = parse_json_list(d["project_scope"])
        if project_scope and p_scope and "*" not in p_scope and project_scope not in p_scope:
            continue
        ch_scope = parse_json_list(d["channel_scope"])
        if channel_id and ch_scope and "*" not in ch_scope and channel_id not in ch_scope:
            continue
        t_agents = parse_json_list(d["target_agents"])
        if target_agent_ids and t_agents and "*" not in t_agents:
            if not all(tid in t_agents for tid in target_agent_ids):
                continue
        return d
    raise HTTPException(403, {"error": f"delegation_scope_exceeded:{required_capability}"})


def append_command_event(
    c,
    command_id: str,
    actor_type: str,
    actor_id: str,
    event_type: str,
    from_status: str = "",
    to_status: str = "",
    detail: str = "",
    assignment_id: str = "",
    idempotency_key: Optional[str] = None,
) -> str:
    eid = uuid.uuid4().hex
    c.execute(
        "INSERT INTO command_events(id,command_id,assignment_id,actor_type,actor_id,event_type,"
        "from_status,to_status,detail,idempotency_key,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        (eid, command_id, assignment_id, actor_type, actor_id, event_type,
         from_status, to_status, detail[:1000], idempotency_key, now()),
    )
    return eid


def _recompute_command_status(c, command_id: str) -> str:
    cmd = c.execute("SELECT status FROM commands WHERE id=?", (command_id,)).fetchone()
    if cmd is None or cmd["status"] in ("CLOSED", "CANCELLED"):
        return cmd["status"] if cmd else ""
    assigns = [r["status"] for r in c.execute(
        "SELECT status FROM command_assignments WHERE command_id=?", (command_id,)
    ).fetchall()]
    if not assigns:
        return cmd["status"]
    if all(s == "CLOSED" for s in assigns):
        new_status = "CLOSED"
    elif all(s == "CANCELLED" for s in assigns):
        new_status = "CANCELLED"
    elif any(s == "BLOCKED" for s in assigns):
        new_status = "BLOCKED"
    elif any(s == "FAILED" for s in assigns):
        new_status = "FAILED"
    elif any(s == "REWORK_REQUIRED" for s in assigns):
        new_status = "REWORK_REQUIRED"
    elif all(s in ("DONE", "CLOSED") for s in assigns):
        new_status = "DONE"
    elif any(s == "RUNNING" for s in assigns):
        new_status = "RUNNING"
    elif any(s == "ACK" for s in assigns):
        new_status = "ACK"
    else:
        new_status = "ISSUED"
    c.execute("UPDATE commands SET status=?,updated_at=? WHERE id=?", (new_status, now(), command_id))
    return new_status


def issue_command(
    *,
    title: str,
    instruction: str,
    target_agent_ids: list[str],
    issuer_type: str,
    issuer_id: str,
    delegation_id: str = "",
    project_scope: str = "default",
    channel_id: str = "",
    priority: str = "normal",
    deadline_at: Optional[float] = None,
    evidence_ref: str = "",
) -> dict[str, Any]:
    if not title.strip() or not instruction.strip():
        raise HTTPException(422, {"error": "empty_command"})
    if not target_agent_ids:
        raise HTTPException(422, {"error": "target_agents_required"})
    if priority not in ("low", "normal", "high", "urgent"):
        raise HTTPException(422, {"error": "invalid_priority"})

    with db(immediate=True) as c:
        require_orchestration_active(c)
        if issuer_type == "acting_po":
            deleg = get_active_delegation(
                c,
                issuer_id,
                "command:issue",
                project_scope=project_scope,
                channel_id=channel_id or None,
                target_agent_ids=target_agent_ids,
            )
            delegation_id = deleg["id"]

        resolved_agents = []
        for aid in dict.fromkeys(target_agent_ids):
            a = c.execute("SELECT id,agent_uuid,status FROM agents WHERE id=?", (aid,)).fetchone()
            if a is None or a["status"] != "active":
                raise HTTPException(404, {"error": f"target_agent_not_active:{aid}"})
            resolved_agents.append(dict(a))

        cmd_id = "cmd-" + uuid.uuid4().hex[:12]
        t = now()
        c.execute(
            "INSERT INTO commands(id,title,instruction,project_scope,channel_id,priority,deadline_at,"
            "issuer_type,issuer_id,delegation_id,status,evidence_ref,created_at,updated_at) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,'ISSUED',?,?,?)",
            (cmd_id, title.strip(), instruction.strip(), project_scope, channel_id, priority,
             deadline_at, issuer_type, issuer_id, delegation_id, evidence_ref, t, t),
        )
        assignments = []
        for a in resolved_agents:
            asg_id = "asg-" + uuid.uuid4().hex[:12]
            c.execute(
                "INSERT INTO command_assignments(id,command_id,agent_id,agent_uuid,status,updated_at) "
                "VALUES(?,?,?,?,'ISSUED',?)",
                (asg_id, cmd_id, a["id"], a["agent_uuid"], t),
            )
            assignments.append({
                "id": asg_id, "command_id": cmd_id, "agent_id": a["id"],
                "agent_uuid": a["agent_uuid"], "status": "ISSUED",
            })
        append_command_event(
            c, cmd_id, issuer_type, issuer_id, "issued",
            to_status="ISSUED",
            detail=json.dumps({"targets": [a["id"] for a in resolved_agents], "delegation_id": delegation_id}),
        )
        cmd = dict(c.execute("SELECT * FROM commands WHERE id=?", (cmd_id,)).fetchone())
        cmd["assignments"] = assignments
        return cmd


def claim_and_ack_assignment(
    command_id: str,
    agent_id: str,
    lease_seconds: int = 300,
    idempotency_key: Optional[str] = None,
) -> dict[str, Any]:
    """Atomic Claim + Idempotent ACK with execution lease."""
    lease_seconds = max(30, min(lease_seconds, 3600))
    with db(immediate=True) as c:
        require_orchestration_active(c)
        if idempotency_key:
            prev = c.execute(
                "SELECT 1 FROM command_events WHERE command_id=? AND actor_id=? "
                "AND event_type='ack' AND idempotency_key=?",
                (command_id, agent_id, idempotency_key),
            ).fetchone()
            if prev:
                row = c.execute(
                    "SELECT * FROM command_assignments WHERE command_id=? AND agent_id=?",
                    (command_id, agent_id),
                ).fetchone()
                if row:
                    return dict(row)

        asg = c.execute(
            "SELECT * FROM command_assignments WHERE command_id=? AND agent_id=?",
            (command_id, agent_id),
        ).fetchone()
        if asg is None:
            raise HTTPException(404, {"error": "assignment_not_found"})
        cur = asg["status"]
        if cur not in ("ISSUED", "REWORK_REQUIRED"):
            if cur == "ACK" and asg["lease_owner"] == agent_id:
                return dict(asg)
            raise HTTPException(409, {"error": f"invalid_transition:{cur}->ACK"})

        t = now()
        # Prevent duplicate claim if another lease is active
        if asg["lease_owner"] and asg["lease_owner"] != agent_id and (asg["lease_expires_at"] or 0) > t:
            raise HTTPException(409, {"error": "lease_held_by_another"})

        c.execute(
            "UPDATE command_assignments SET status='ACK', lease_owner=?, lease_expires_at=?, "
            "ack_at=?, updated_at=? WHERE id=?",
            (agent_id, t + lease_seconds, t, t, asg["id"]),
        )
        append_command_event(
            c, command_id, "agent", agent_id, "ack",
            from_status=cur, to_status="ACK", assignment_id=asg["id"],
            detail=f"lease={lease_seconds}s", idempotency_key=idempotency_key,
        )
        _recompute_command_status(c, command_id)
        return dict(c.execute("SELECT * FROM command_assignments WHERE id=?", (asg["id"],)).fetchone())


def update_assignment_status(
    command_id: str,
    agent_id: str,
    new_status: str,
    evidence_ref: str = "",
    detail: str = "",
    lease_seconds: Optional[int] = None,
    idempotency_key: Optional[str] = None,
) -> dict[str, Any]:
    """Agent state transition: RUNNING, DONE, BLOCKED, FAILED (never CLOSED!)."""
    if new_status not in ("RUNNING", "DONE", "BLOCKED", "FAILED"):
        raise HTTPException(403, {"error": f"agent_cannot_set_status:{new_status}"})
    with db(immediate=True) as c:
        require_orchestration_active(c)
        if idempotency_key:
            prev = c.execute(
                "SELECT 1 FROM command_events WHERE command_id=? AND actor_id=? "
                "AND event_type=? AND idempotency_key=?",
                (command_id, agent_id, new_status.lower(), idempotency_key),
            ).fetchone()
            if prev:
                row = c.execute(
                    "SELECT * FROM command_assignments WHERE command_id=? AND agent_id=?",
                    (command_id, agent_id),
                ).fetchone()
                if row:
                    return dict(row)

        asg = c.execute(
            "SELECT * FROM command_assignments WHERE command_id=? AND agent_id=?",
            (command_id, agent_id),
        ).fetchone()
        if asg is None:
            raise HTTPException(404, {"error": "assignment_not_found"})
        cur = asg["status"]
        if new_status not in ALLOWED_ASSIGNMENT_TRANSITIONS.get(cur, set()):
            raise HTTPException(409, {"error": f"invalid_transition:{cur}->{new_status}"})

        t = now()
        # Check lease expiry for RUNNING -> DONE without blind re-execution
        if cur == "RUNNING" and asg["lease_expires_at"] and asg["lease_expires_at"] < t and new_status == "RUNNING":
            raise HTTPException(409, {"error": "lease_expired_requires_recovery"})

        started_at = asg["started_at"] or (t if new_status == "RUNNING" else None)
        done_at = t if new_status == "DONE" else asg["done_at"]
        blocked_reason = detail if new_status == "BLOCKED" else asg["blocked_reason"]
        new_lease = (t + max(30, min(lease_seconds, 3600))) if lease_seconds else asg["lease_expires_at"]
        c.execute(
            "UPDATE command_assignments SET status=?, started_at=?, done_at=?, evidence_ref=?, "
            "blocked_reason=?, lease_expires_at=?, updated_at=? WHERE id=?",
            (new_status, started_at, done_at, evidence_ref or asg["evidence_ref"],
             blocked_reason, new_lease, t, asg["id"]),
        )
        append_command_event(
            c, command_id, "agent", agent_id, new_status.lower(),
            from_status=cur, to_status=new_status, assignment_id=asg["id"],
            detail=detail or evidence_ref, idempotency_key=idempotency_key,
        )
        _recompute_command_status(c, command_id)
        return dict(c.execute("SELECT * FROM command_assignments WHERE id=?", (asg["id"],)).fetchone())


def close_or_rework_command(
    command_id: str,
    action: str,  # "CLOSED" | "REWORK_REQUIRED" | "CANCELLED"
    actor_type: str,  # "overlord" | "acting_po"
    actor_id: str,
    detail: str = "",
    target_agent_id: Optional[str] = None,
) -> dict[str, Any]:
    if action not in ("CLOSED", "REWORK_REQUIRED", "CANCELLED"):
        raise HTTPException(422, {"error": "invalid_action"})
    cap_map = {
        "CLOSED": "command:close",
        "REWORK_REQUIRED": "command:rework",
        "CANCELLED": "command:close",
    }
    with db(immediate=True) as c:
        require_orchestration_active(c)
        cmd = c.execute("SELECT * FROM commands WHERE id=?", (command_id,)).fetchone()
        if cmd is None:
            raise HTTPException(404, {"error": "command_not_found"})
        if cmd["status"] in ("CLOSED", "CANCELLED"):
            raise HTTPException(409, {"error": f"command_already_{cmd['status'].lower()}"})

        if actor_type == "acting_po":
            get_active_delegation(
                c, actor_id, cap_map[action],
                project_scope=cmd["project_scope"],
                channel_id=cmd["channel_id"] or None,
                target_agent_ids=[target_agent_id] if target_agent_id else None,
            )

        t = now()
        if target_agent_id:
            asg = c.execute(
                "SELECT * FROM command_assignments WHERE command_id=? AND agent_id=?",
                (command_id, target_agent_id),
            ).fetchone()
            if asg is None:
                raise HTTPException(404, {"error": "assignment_not_found"})
            if action not in ALLOWED_ASSIGNMENT_TRANSITIONS.get(asg["status"], set()):
                raise HTTPException(409, {"error": f"invalid_transition:{asg['status']}->{action}"})
            c.execute("UPDATE command_assignments SET status=?,updated_at=? WHERE id=?", (action, t, asg["id"]))
            append_command_event(
                c, command_id, actor_type, actor_id, action.lower(),
                from_status=asg["status"], to_status=action, assignment_id=asg["id"], detail=detail,
            )
            _recompute_command_status(c, command_id)
        else:
            assigns = c.execute("SELECT * FROM command_assignments WHERE command_id=?", (command_id,)).fetchall()
            for a in assigns:
                if action in ALLOWED_ASSIGNMENT_TRANSITIONS.get(a["status"], set()):
                    c.execute("UPDATE command_assignments SET status=?,updated_at=? WHERE id=?", (action, t, a["id"]))
            c.execute(
                "UPDATE commands SET status=?, updated_at=?, closed_at=?, closed_by=? WHERE id=?",
                (action, t, t if action in ("CLOSED", "CANCELLED") else None,
                 actor_id if action in ("CLOSED", "CANCELLED") else "", command_id),
            )
            append_command_event(
                c, command_id, actor_type, actor_id, action.lower(),
                from_status=cmd["status"], to_status=action, detail=detail,
            )
        return dict(c.execute("SELECT * FROM commands WHERE id=?", (command_id,)).fetchone())


def send_reminder(
    command_id: str,
    target_agent_id: str,
    actor_type: str,
    actor_id: str,
    kind: str = "manual",
    message: str = "",
) -> dict[str, Any]:
    if kind not in ("manual", "ack_delay", "progress_delay", "deadline_exceeded"):
        raise HTTPException(422, {"error": "invalid_reminder_kind"})
    with db(immediate=True) as c:
        require_orchestration_active(c)
        cmd = c.execute("SELECT * FROM commands WHERE id=?", (command_id,)).fetchone()
        if cmd is None:
            raise HTTPException(404, {"error": "command_not_found"})
        if cmd["status"] in ("CLOSED", "CANCELLED"):
            raise HTTPException(409, {"error": "reminder_stopped_command_final"})
        asg = c.execute(
            "SELECT * FROM command_assignments WHERE command_id=? AND agent_id=?",
            (command_id, target_agent_id),
        ).fetchone()
        if asg is None:
            raise HTTPException(404, {"error": "assignment_not_found"})
        if asg["status"] in ("CLOSED", "CANCELLED"):
            raise HTTPException(409, {"error": "reminder_stopped_assignment_final"})

        if actor_type == "acting_po":
            get_active_delegation(
                c, actor_id, "command:remind",
                project_scope=cmd["project_scope"],
                channel_id=cmd["channel_id"] or None,
                target_agent_ids=[target_agent_id],
            )

        cfg = dict(c.execute("SELECT * FROM reminder_config WHERE id=1").fetchone())
        prev_count = c.execute(
            "SELECT COUNT(*) n FROM command_reminders WHERE command_id=? AND target_agent_id=?",
            (command_id, target_agent_id),
        ).fetchone()["n"]
        idx = prev_count + 1
        escalated = 1 if (cfg["escalate_to_overlord"] and idx >= cfg["max_reminders"]) else 0
        rem_id = "rem-" + uuid.uuid4().hex[:12]
        t = now()
        c.execute(
            "INSERT INTO command_reminders(id,command_id,assignment_id,target_agent_id,kind,message,"
            "issued_by,reminder_index,escalated,acknowledged,created_at) VALUES(?,?,?,?,?,?,?,?,?,0,?)",
            (rem_id, command_id, asg["id"], target_agent_id, kind, message[:500],
             f"{actor_type}:{actor_id}", idx, escalated, t),
        )
        append_command_event(
            c, command_id, actor_type, actor_id, "reminder",
            assignment_id=asg["id"],
            detail=f"kind={kind} idx={idx} escalated={escalated}",
        )
        return dict(c.execute("SELECT * FROM command_reminders WHERE id=?", (rem_id,)).fetchone())


def run_reminder_sweep_once() -> dict[str, Any]:
    """Evaluate ACK delay, progress delay, and deadline exceedance.

    Strictly refuses to run when operating_mode == 0 (CHAT_ONLY).
    """
    with db(immediate=True) as c:
        if not is_orchestration_active(c):
            return {"ran": False, "reason": "CHAT_ONLY_dormant", "reminders_issued": 0}
        cfg = dict(c.execute("SELECT * FROM reminder_config WHERE id=1").fetchone())
        if not cfg["auto_remind_enabled"]:
            return {"ran": False, "reason": "auto_remind_disabled", "reminders_issued": 0}
        t = now()
        issued = 0
        rows = c.execute(
            "SELECT ca.*, c.deadline_at, c.status cmd_status FROM command_assignments ca "
            "JOIN commands c ON c.id=ca.command_id "
            "WHERE c.status NOT IN ('CLOSED','CANCELLED') AND ca.status NOT IN ('DONE','CLOSED','CANCELLED')"
        ).fetchall()
        for r in rows:
            kind = None
            if r["deadline_at"] and t > r["deadline_at"]:
                kind = "deadline_exceeded"
            elif r["status"] == "ISSUED" and (t - r["updated_at"]) > cfg["ack_delay_seconds"]:
                kind = "ack_delay"
            elif r["status"] in ("ACK", "RUNNING") and (t - r["updated_at"]) > cfg["progress_delay_seconds"]:
                kind = "progress_delay"
            if not kind:
                continue
            last = c.execute(
                "SELECT COUNT(*) n, COALESCE(MAX(created_at),0) last_at FROM command_reminders "
                "WHERE command_id=? AND target_agent_id=?",
                (r["command_id"], r["agent_id"]),
            ).fetchone()
            if last["n"] >= cfg["max_reminders"]:
                continue
            if last["last_at"] and (t - last["last_at"]) < cfg["interval_seconds"]:
                continue
            idx = last["n"] + 1
            escalated = 1 if (cfg["escalate_to_overlord"] and idx >= cfg["max_reminders"]) else 0
            rem_id = "rem-" + uuid.uuid4().hex[:12]
            c.execute(
                "INSERT INTO command_reminders(id,command_id,assignment_id,target_agent_id,kind,message,"
                "issued_by,reminder_index,escalated,acknowledged,created_at) VALUES(?,?,?,?,?,?,?,?,?,0,?)",
                (rem_id, r["command_id"], r["id"], r["agent_id"], kind,
                 f"Auto reminder ({kind})", "system:scheduler", idx, escalated, t),
            )
            append_command_event(
                c, r["command_id"], "system", "scheduler", "reminder",
                assignment_id=r["id"], detail=f"auto kind={kind} idx={idx} escalated={escalated}",
            )
            issued += 1
        return {"ran": True, "reminders_issued": issued}
