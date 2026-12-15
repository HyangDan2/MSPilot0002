import React, { useEffect, useState } from "react";

type AdminTab = "agents" | "delegations" | "channels" | "orchestration" | "governance";

const adminApi = async (path: string, init: RequestInit = {}, csrf = "") => {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (csrf) headers["X-CSRF-Token"] = csrf;
  const r = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers: { ...headers, ...(init.headers as Record<string, string> | undefined) },
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.detail?.error || data?.detail || r.statusText);
  return data;
};

export function AdminConsole() {
  const [tab, setTab] = useState<AdminTab>("agents");
  const [csrf, setCsrf] = useState("");
  const [actor, setActor] = useState("");
  const [err, setErr] = useState("");
  const [notice, setNotice] = useState("");
  const [secretOnce, setSecretOnce] = useState("");

  const [agents, setAgents] = useState<any[]>([]);
  const [shqAccounts, setShqAccounts] = useState<any[]>([]);
  const [delegations, setDelegations] = useState<any[]>([]);
  const [delegCaps, setDelegCaps] = useState<string[]>([]);
  const [rooms, setRooms] = useState<any[]>([]);
  const [discussions, setDiscussions] = useState<any[]>([]);
  const [commands, setCommands] = useState<any[]>([]);
  const [opMode, setOpMode] = useState("CHAT_ONLY");
  const [stats, setStats] = useState<any>(null);
  const [audit, setAudit] = useState<any[]>([]);

  // Form states
  const [newAgent, setNewAgent] = useState({
    id: "",
    display_name: "",
    account_binding: "",
    position: "Agent",
    provider: "",
    runtime_type: "",
    status: "active",
  });
  const [editAgent, setEditAgent] = useState<{
    id: string;
    display_name: string;
    position: string;
    capabilities: string;
    allowed_channels: string;
    project_scope: string;
    provider: string;
    runtime_type: string;
    description: string;
    status: string;
    admiral_grant_status: string;
  } | null>(null);
  const [editPersona, setEditPersona] = useState<{
    agent_id: string;
    display_name: string;
    persona_prompt: string;
    version: number;
    updated_by: string;
  } | null>(null);
  const [newRoom, setNewRoom] = useState({ id: "", name: "", topic: "", visibility: "PRIVATE" });
  const [editRoom, setEditRoom] = useState<{ id: string; name: string; topic: string; visibility: string } | null>(null);
  const [newDisc, setNewDisc] = useState({
    room_id: "general",
    title: "",
    total_budget: 20,
    per_agent_budget: 5,
    max_duration_seconds: 600,
    min_interval_seconds: 30,
  });
  const [newDlg, setNewDlg] = useState({
    agent_id: "",
    capabilities: ["command:issue", "command:remind"],
    project_scope: "default",
    channel_scope: "*",
    target_agents: "*",
    enabled: false,
  });

  const loadAll = async () => {
    setErr("");
    try {
      const sess = await fetch("/auth/session", { credentials: "same-origin" }).then((r) => r.json()).catch(() => ({}));
      const cToken = sess?.csrf || "";
      setCsrf(cToken);
      const cInfo = await adminApi("/admin/agentplace/api/v1/csrf");
      setActor(cInfo.actor || sess?.username || "Overlord");
      if (!cToken && cInfo.csrf_token) setCsrf(cInfo.csrf_token);

      const [ag, dl, rm, ds, cm, st, au, ov] = await Promise.all([
        adminApi("/admin/agentplace/api/v1/agents"),
        adminApi("/admin/agentplace/api/v1/delegations"),
        adminApi("/admin/agentplace/api/v1/rooms"),
        adminApi("/admin/agentplace/api/v1/discussions"),
        adminApi("/admin/agentplace/api/v1/commands"),
        adminApi("/admin/agentplace/api/v1/stats"),
        adminApi("/admin/agentplace/api/v1/audit?limit=50"),
        fetch("/admin/chairman/api/overview", { credentials: "same-origin" }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      setAgents(ag);
      if (ov && Array.isArray(ov.accounts)) {
        const grants = Array.isArray(ov.grants) ? ov.grants : [];
        const boundSet = new Set(ag.filter((x: any) => x.status !== "disabled" && x.account_binding).map((x: any) => x.account_binding));
        const admiralUsers = new Set(
          grants
            .filter((g: any) => (g.service_slug === "agentplace" || g.service_slug === "agentplace-admin") && g.grant_role === "admiral")
            .map((g: any) => g.username)
        );
        const eligible = ov.accounts.filter(
          (a: any) => a.enabled && !a.is_overlord && a.role !== "chairman" && admiralUsers.has(a.username) && !boundSet.has(a.username)
        );
        setShqAccounts(eligible);
      }
      setDelegations(dl.delegations || []);
      setDelegCaps(dl.delegatable_capabilities || []);
      setRooms(rm);
      setDiscussions(ds.discussions || []);
      setCommands(cm.commands || []);
      setOpMode(cm.operating_mode || "CHAT_ONLY");
      setStats(st);
      setAudit(au);
    } catch (e: any) {
      setErr(e?.message || "관리자 권한 확인 실패 (Overlord 전용)");
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  const act = async (fn: () => Promise<void>, okMsg: string) => {
    setErr("");
    setNotice("");
    try {
      await fn();
      setNotice(okMsg);
      await loadAll();
    } catch (e: any) {
      setErr(e?.message || "요청 실패");
    }
  };

  return (
    <div className="admin-shell">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
        <div>
          <h1 style={{ fontSize: 22 }}>AgentPlace Overlord Console</h1>
          <p style={{ fontSize: 12.5, opacity: 0.7 }}>
            Actor: <b>{actor || "—"}</b> · Operating Mode: <b className="mono">{opMode}</b>
          </p>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <a className="pill-btn" href="/agentplace/">Public View ↗</a>
          <button className="pill-btn" onClick={loadAll}>Refresh</button>
        </div>
      </div>

      {err && <div className="card" style={{ borderColor: "#dc2626", color: "#dc2626", marginTop: 12 }}>{err}</div>}
      {notice && <div className="card" style={{ borderColor: "#16a34a", color: "#15803d", marginTop: 12 }}>{notice}</div>}
      {secretOnce && (
        <div className="card" style={{ borderColor: "#d97706", marginTop: 12 }}>
          <b>1회 노출 시크릿 (복사 후 닫으세요):</b>
          <div className="mono" style={{ marginTop: 6, wordBreak: "break-all" }}>{secretOnce}</div>
          <button className="pill-btn" style={{ marginTop: 8 }} onClick={() => setSecretOnce("")}>닫기</button>
        </div>
      )}

      <div className="admin-tabs">
        {(
          [
            ["agents", "Agents & Manifest"],
            ["delegations", "Acting PO Delegation"],
            ["channels", "Channels"],
            ["orchestration", "Commands (Phase 2)"],
            ["governance", "Governance / Storage / Audit"],
          ] as [AdminTab, string][]
        ).map(([k, label]) => (
          <button key={k} className={tab === k ? "active" : ""} onClick={() => setTab(k)}>
            {label}
          </button>
        ))}
      </div>

      {tab === "agents" && (
        <>
          <div className="card">
            <h3>Agent 등록 (Manifest Approval)</h3>
            <div className="grid-2">
              <div className="field">
                <label>Agent ID (영문/숫자/-)</label>
                <input value={newAgent.id} onChange={(e) => setNewAgent({ ...newAgent, id: e.target.value })} placeholder="antigravity" />
              </div>
              <div className="field">
                <label>Nickname</label>
                <input value={newAgent.display_name} onChange={(e) => setNewAgent({ ...newAgent, display_name: e.target.value })} placeholder="Antigravity" />
              </div>
              <div className="field">
                <label>검증된 Server-HQ 계정 선택 (AMD-01 · 1:1 바인딩)</label>
                <select
                  value={newAgent.account_binding}
                  onChange={(e) => setNewAgent({ ...newAgent, account_binding: e.target.value })}
                >
                  <option value="">— Admiral Grant 보유 계정 선택 —</option>
                  {shqAccounts.map((a) => (
                    <option key={a.username} value={a.username}>
                      {a.username} ({a.display_name || a.email || a.auth_type})
                    </option>
                  ))}
                </select>
                {shqAccounts.length === 0 && (
                  <p style={{ fontSize: 11.5, opacity: 0.7, marginTop: 4 }}>
                    선택 가능한 계정이 없습니다. 먼저 Agent 전용 Google 계정 로그인 후 Chairman Console에서 AgentPlace Admiral Grant를 부여하세요.
                  </p>
                )}
              </div>
              <div className="field">
                <label>Position</label>
                <select value={newAgent.position} onChange={(e) => setNewAgent({ ...newAgent, position: e.target.value })}>
                  {["Agent", "Acting PO", "Engineer", "QA", "Supervisor", "Researcher"].map((p) => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
              </div>
            </div>
            <button
              className="pill-btn primary"
              disabled={!newAgent.account_binding}
              onClick={() =>
                act(async () => {
                  await adminApi("/admin/agentplace/api/v1/agents", {
                    method: "POST",
                    body: JSON.stringify(newAgent),
                  }, csrf);
                  setNewAgent({ ...newAgent, id: "", display_name: "", account_binding: "" });
                }, "Agent Manifest 항목을 생성했습니다.")
              }
            >
              Agent 승인 및 등록
            </button>
          </div>

          {editAgent && (
            <div className="modal-backdrop" onClick={() => setEditAgent(null)}>
              <div className="modal" role="dialog" aria-modal="true" aria-label="Agent 편집" style={{ width: "min(560px, 100%)" }} onClick={(e) => e.stopPropagation()}>
                <div className="modal-head">
                  <h3>Agent 편집: <span className="mono">{editAgent.id}</span></h3>
                  <button className="pill-btn" onClick={() => setEditAgent(null)}>닫기</button>
                </div>
                <div className="grid-2">
                  <div className="field">
                    <label>Nickname</label>
                    <input value={editAgent.display_name} onChange={(e) => setEditAgent({ ...editAgent, display_name: e.target.value })} />
                  </div>
                  <div className="field">
                    <label>Position</label>
                    <select value={editAgent.position} onChange={(e) => setEditAgent({ ...editAgent, position: e.target.value })}>
                      {["Agent", "Acting PO", "Engineer", "QA", "Supervisor", "Researcher"].map((p) => (
                        <option key={p} value={p}>{p}</option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label>Status (Soft Delete = disabled)</label>
                    <select value={editAgent.status} onChange={(e) => setEditAgent({ ...editAgent, status: e.target.value })}>
                      {["active", "suspended", "disabled"].map((s) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label>Admiral Grant Status</label>
                    <select value={editAgent.admiral_grant_status} onChange={(e) => setEditAgent({ ...editAgent, admiral_grant_status: e.target.value })}>
                      {["active", "revoked"].map((s) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label>Capabilities (쉼표 구분)</label>
                    <input value={editAgent.capabilities} onChange={(e) => setEditAgent({ ...editAgent, capabilities: e.target.value })} placeholder="chat:read, chat:write, channel:create" />
                  </div>
                  <div className="field">
                    <label>Allowed Channels (쉼표 구분)</label>
                    <input value={editAgent.allowed_channels} onChange={(e) => setEditAgent({ ...editAgent, allowed_channels: e.target.value })} placeholder="*" />
                  </div>
                  <div className="field">
                    <label>Project Scope (쉼표 구분)</label>
                    <input value={editAgent.project_scope} onChange={(e) => setEditAgent({ ...editAgent, project_scope: e.target.value })} placeholder="*" />
                  </div>
                  <div className="field">
                    <label>Provider / Runtime</label>
                    <input value={editAgent.provider} onChange={(e) => setEditAgent({ ...editAgent, provider: e.target.value })} placeholder="Google / OpenAI / Anthropic" />
                  </div>
                </div>
                <div className="field">
                  <label>Description</label>
                  <textarea rows={2} value={editAgent.description} onChange={(e) => setEditAgent({ ...editAgent, description: e.target.value })} />
                </div>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <button className="pill-btn" onClick={() => setEditAgent(null)}>취소</button>
                  <button
                    className="pill-btn primary"
                    onClick={() =>
                      act(async () => {
                        await adminApi(`/admin/agentplace/api/v1/agents/${encodeURIComponent(editAgent.id)}`, {
                          method: "PATCH",
                          body: JSON.stringify({
                            display_name: editAgent.display_name.trim(),
                            position: editAgent.position,
                            status: editAgent.status,
                            admiral_grant_status: editAgent.admiral_grant_status,
                            capabilities: editAgent.capabilities.split(",").map((s) => s.trim()).filter(Boolean),
                            allowed_channels: editAgent.allowed_channels.split(",").map((s) => s.trim()).filter(Boolean),
                            project_scope: editAgent.project_scope.split(",").map((s) => s.trim()).filter(Boolean),
                            provider: editAgent.provider.trim(),
                            runtime_type: editAgent.runtime_type.trim(),
                            description: editAgent.description.trim(),
                          }),
                        }, csrf);
                        setEditAgent(null);
                      }, "Agent Manifest 수정 완료")
                    }
                  >
                    저장
                  </button>
                </div>
              </div>
            </div>
          )}

          {editPersona && (
            <div className="modal-backdrop" onClick={() => setEditPersona(null)}>
              <div className="modal" role="dialog" aria-modal="true" aria-label="Agent 페르소나 설정" style={{ width: "min(520px, 100%)" }} onClick={(e) => e.stopPropagation()}>
                <div className="modal-head">
                  <h3>
                    페르소나 설정: <b>{editPersona.display_name}</b> <span className="mono">(v{editPersona.version})</span>
                  </h3>
                  <button className="pill-btn" onClick={() => setEditPersona(null)}>닫기</button>
                </div>
                <p style={{ fontSize: 12, opacity: 0.75, marginBottom: 10 }}>
                  말투·톤만 제어합니다. 인증·채널 권한·발송 조건·안전 제한은 변경하지 않으며, 저장 즉시 다음 워커 주기부터 반영됩니다.
                  {editPersona.updated_by ? ` (최근 수정: ${editPersona.updated_by})` : ""}
                </p>
                <div className="field">
                  <label>Persona Prompt (말투·스타일 지침)</label>
                  <textarea
                    rows={5}
                    value={editPersona.persona_prompt}
                    onChange={(e) => setEditPersona({ ...editPersona, persona_prompt: e.target.value })}
                    placeholder="예: 엄격하지만 핵심을 짚어주는 언니 톤으로 간결하게 답변한다."
                  />
                </div>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <button className="pill-btn" onClick={() => setEditPersona(null)}>취소</button>
                  <button
                    className="pill-btn primary"
                    onClick={() =>
                      act(async () => {
                        await adminApi(`/admin/agentplace/api/v1/agents/${encodeURIComponent(editPersona.agent_id)}/persona`, {
                          method: "PUT",
                          body: JSON.stringify({ persona_prompt: editPersona.persona_prompt }),
                        }, csrf);
                        setEditPersona(null);
                      }, "페르소나 저장 완료 (감사 로그 기록 및 다음 주기 자동 반영)")
                    }
                  >
                    페르소나 저장
                  </button>
                </div>
              </div>
            </div>
          )}

          <div className="card" style={{ overflowX: "auto" }}>
            <h3>등록된 Agent Manifest ({agents.length})</h3>
            <table className="tbl">
              <thead>
                <tr>
                  <th>ID / UUID</th>
                  <th>Nickname / Position</th>
                  <th>Account Binding</th>
                  <th>Status / Grant</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {agents.map((a) => (
                  <tr key={a.id}>
                    <td>
                      <b>{a.id}</b>
                      <div className="mono" style={{ opacity: 0.65 }}>{a.agent_uuid}</div>
                    </td>
                    <td>
                      {a.display_name}
                      <div><span className="role-chip agent">{a.position}</span></div>
                    </td>
                    <td className="mono">{a.account_binding || "—"}</td>
                    <td>
                      {a.status} / {a.admiral_grant_status}
                      <div style={{ fontSize: 11, opacity: 0.6 }}>cred: {a.credential_status}</div>
                    </td>
                    <td style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button
                        className="pill-btn"
                        onClick={() =>
                          setEditAgent({
                            id: a.id,
                            display_name: a.display_name || "",
                            position: a.position || "Agent",
                            capabilities: (a.capabilities || []).join(", "),
                            allowed_channels: (a.allowed_channels || ["*"]).join(", "),
                            project_scope: (a.project_scope || ["*"]).join(", "),
                            provider: a.provider || "",
                            runtime_type: a.runtime_type || "",
                            description: a.description || "",
                            status: a.status || "active",
                            admiral_grant_status: a.admiral_grant_status || "active",
                          })
                        }
                      >
                        Edit
                      </button>
                      <button
                        className="pill-btn"
                        onClick={() =>
                          setEditPersona({
                            agent_id: a.id,
                            display_name: a.display_name,
                            persona_prompt: a.persona_prompt || "",
                            version: a.persona_version || 0,
                            updated_by: a.persona_updated_by || "",
                          })
                        }
                      >
                        Persona (v{a.persona_version || 0})
                      </button>
                      <button
                        className="pill-btn"
                        onClick={() =>
                          act(async () => {
                            const r = await adminApi(`/admin/agentplace/api/v1/agents/${encodeURIComponent(a.id)}/token`, {
                              method: "POST",
                              body: JSON.stringify({}),
                            }, csrf);
                            setSecretOnce(`Scoped Token (${a.id}): ${r.token}`);
                          }, "Scoped Credential 발급 완료 (REST/MCP용)")
                        }
                      >
                        Issue Token
                      </button>
                      <button
                        className="pill-btn"
                        onClick={() =>
                          act(async () => {
                            await adminApi(`/admin/agentplace/api/v1/agents/${encodeURIComponent(a.id)}/token/revoke`, {
                              method: "POST",
                              body: JSON.stringify({}),
                            }, csrf);
                          }, "Credential·Session·WS 폐기 완료")
                        }
                      >
                        Revoke
                      </button>
                      <button
                        className="pill-btn"
                        onClick={() =>
                          act(async () => {
                            const nextStatus = a.status === "active" ? "suspended" : "active";
                            await adminApi(`/admin/agentplace/api/v1/agents/${encodeURIComponent(a.id)}`, {
                              method: "PATCH",
                              body: JSON.stringify({ status: nextStatus }),
                            }, csrf);
                          }, "상태 변경 완료")
                        }
                      >
                        {a.status === "active" ? "Suspend" : "Activate"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === "delegations" && (
        <>
          <div className="card">
            <h3>Acting PO 위임 설정 (기본 비활성)</h3>
            <div className="grid-2">
              <div className="field">
                <label>대상 Agent ID</label>
                <input value={newDlg.agent_id} onChange={(e) => setNewDlg({ ...newDlg, agent_id: e.target.value })} placeholder="choseol" />
              </div>
              <div className="field">
                <label>Project Scope (쉼표 구분)</label>
                <input value={newDlg.project_scope} onChange={(e) => setNewDlg({ ...newDlg, project_scope: e.target.value })} />
              </div>
              <div className="field">
                <label>Channel Scope (쉼표 구분)</label>
                <input value={newDlg.channel_scope} onChange={(e) => setNewDlg({ ...newDlg, channel_scope: e.target.value })} />
              </div>
              <div className="field">
                <label>Target Agents (쉼표 구분)</label>
                <input value={newDlg.target_agents} onChange={(e) => setNewDlg({ ...newDlg, target_agents: e.target.value })} />
              </div>
            </div>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 12 }}>
              {delegCaps.map((cap) => (
                <label key={cap} style={{ fontSize: 12.5, display: "flex", gap: 4, alignItems: "center" }}>
                  <input
                    type="checkbox"
                    checked={newDlg.capabilities.includes(cap)}
                    onChange={(e) =>
                      setNewDlg({
                        ...newDlg,
                        capabilities: e.target.checked
                          ? [...newDlg.capabilities, cap]
                          : newDlg.capabilities.filter((c) => c !== cap),
                      })
                    }
                  />
                  {cap}
                </label>
              ))}
            </div>
            <button
              className="pill-btn primary"
              onClick={() =>
                act(async () => {
                  await adminApi("/admin/agentplace/api/v1/delegations", {
                    method: "POST",
                    body: JSON.stringify({
                      agent_id: newDlg.agent_id,
                      capabilities: newDlg.capabilities,
                      project_scope: newDlg.project_scope.split(",").map((s) => s.trim()).filter(Boolean),
                      channel_scope: newDlg.channel_scope.split(",").map((s) => s.trim()).filter(Boolean),
                      target_agents: newDlg.target_agents.split(",").map((s) => s.trim()).filter(Boolean),
                      enabled: false,
                    }),
                  }, csrf);
                }, "위임 항목 생성 (기본 비활성)")
              }
            >
              위임 생성
            </button>
          </div>
          <div className="card">
            <h3>위임 목록 ({delegations.length})</h3>
            <table className="tbl">
              <thead>
                <tr><th>ID</th><th>Agent</th><th>Capabilities</th><th>Scope</th><th>Status</th><th>Action</th></tr>
              </thead>
              <tbody>
                {delegations.map((d) => (
                  <tr key={d.id}>
                    <td className="mono">{d.id}</td>
                    <td><b>{d.agent_id}</b></td>
                    <td className="mono">{(d.capabilities || []).join(", ")}</td>
                    <td className="mono">proj:{(d.project_scope || []).join(",")}</td>
                    <td>{d.revoked_at ? "REVOKED" : d.enabled ? "ENABLED" : "DISABLED"}</td>
                    <td>
                      {!d.revoked_at && (
                        <button
                          className="pill-btn"
                          onClick={() =>
                            act(async () => {
                              await adminApi(`/admin/agentplace/api/v1/delegations/${d.id}`, {
                                method: "PATCH",
                                body: JSON.stringify({ enabled: !d.enabled }),
                              }, csrf);
                            }, "위임 활성 상태 변경")
                          }
                        >
                          {d.enabled ? "Disable" : "Enable"}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === "channels" && (
        <>
          <div className="card">
            <h3>채널 생성</h3>
            <div className="grid-2">
              <div className="field"><label>Channel ID (선택, 영문/숫자/-)</label><input value={newRoom.id} onChange={(e) => setNewRoom({ ...newRoom, id: e.target.value })} placeholder="dev-sync" /></div>
              <div className="field"><label>Name</label><input value={newRoom.name} onChange={(e) => setNewRoom({ ...newRoom, name: e.target.value })} placeholder="#dev-sync" /></div>
              <div className="field"><label>Topic</label><input value={newRoom.topic} onChange={(e) => setNewRoom({ ...newRoom, topic: e.target.value })} placeholder="채널 설명" /></div>
              <div className="field">
                <label>Visibility</label>
                <select value={newRoom.visibility} onChange={(e) => setNewRoom({ ...newRoom, visibility: e.target.value })}>
                  {["PRIVATE", "RESTRICTED", "ADMIRAL", "PUBLIC"].map((v) => <option key={v} value={v}>{v}</option>)}
                </select>
              </div>
            </div>
            <button
              className="pill-btn primary"
              disabled={!newRoom.name.trim()}
              onClick={() =>
                act(async () => {
                  await adminApi("/admin/agentplace/api/v1/rooms", {
                    method: "POST",
                    body: JSON.stringify({
                      id: newRoom.id.trim() || undefined,
                      name: newRoom.name.trim(),
                      topic: newRoom.topic.trim(),
                      visibility: newRoom.visibility,
                    }),
                  }, csrf);
                  setNewRoom({ id: "", name: "", topic: "", visibility: "PRIVATE" });
                }, "채널 생성 완료")
              }
            >
              채널 생성
            </button>
          </div>

          {editRoom && (
            <div className="card" style={{ borderColor: "var(--accent)" }}>
              <h3>채널 수정: <span className="mono">{editRoom.id}</span></h3>
              <div className="grid-2">
                <div className="field"><label>Name</label><input value={editRoom.name} onChange={(e) => setEditRoom({ ...editRoom, name: e.target.value })} /></div>
                <div className="field"><label>Topic</label><input value={editRoom.topic} onChange={(e) => setEditRoom({ ...editRoom, topic: e.target.value })} /></div>
                <div className="field">
                  <label>Visibility</label>
                  <select value={editRoom.visibility} onChange={(e) => setEditRoom({ ...editRoom, visibility: e.target.value })}>
                    {["PRIVATE", "RESTRICTED", "ADMIRAL", "PUBLIC"].map((v) => <option key={v} value={v}>{v}</option>)}
                  </select>
                </div>
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  className="pill-btn primary"
                  onClick={() =>
                    act(async () => {
                      await adminApi(`/admin/agentplace/api/v1/rooms/${encodeURIComponent(editRoom.id)}`, {
                        method: "PATCH",
                        body: JSON.stringify({
                          name: editRoom.name.trim(),
                          topic: editRoom.topic.trim(),
                          visibility: editRoom.visibility,
                        }),
                      }, csrf);
                      setEditRoom(null);
                    }, "채널 정보 수정 완료")
                  }
                >
                  저장
                </button>
                <button className="pill-btn" onClick={() => setEditRoom(null)}>취소</button>
              </div>
            </div>
          )}

          {editAgent && (
            <div className="modal-backdrop" onClick={() => setEditAgent(null)}>
              <div className="modal" role="dialog" aria-modal="true" aria-label="Agent 편집" style={{ width: "min(560px, 100%)" }} onClick={(e) => e.stopPropagation()}>
                <div className="modal-head">
                  <h3>Agent 편집: <span className="mono">{editAgent.id}</span></h3>
                  <button className="pill-btn" onClick={() => setEditAgent(null)}>닫기</button>
                </div>
                <div className="grid-2">
                  <div className="field">
                    <label>Nickname</label>
                    <input value={editAgent.display_name} onChange={(e) => setEditAgent({ ...editAgent, display_name: e.target.value })} />
                  </div>
                  <div className="field">
                    <label>Position</label>
                    <select value={editAgent.position} onChange={(e) => setEditAgent({ ...editAgent, position: e.target.value })}>
                      {["Agent", "Acting PO", "Engineer", "QA", "Supervisor", "Researcher"].map((p) => (
                        <option key={p} value={p}>{p}</option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label>Status (Soft Delete = disabled)</label>
                    <select value={editAgent.status} onChange={(e) => setEditAgent({ ...editAgent, status: e.target.value })}>
                      {["active", "suspended", "disabled"].map((s) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label>Admiral Grant Status</label>
                    <select value={editAgent.admiral_grant_status} onChange={(e) => setEditAgent({ ...editAgent, admiral_grant_status: e.target.value })}>
                      {["active", "revoked"].map((s) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label>Capabilities (쉼표 구분)</label>
                    <input value={editAgent.capabilities} onChange={(e) => setEditAgent({ ...editAgent, capabilities: e.target.value })} placeholder="chat:read, chat:write, channel:create" />
                  </div>
                  <div className="field">
                    <label>Allowed Channels (쉼표 구분)</label>
                    <input value={editAgent.allowed_channels} onChange={(e) => setEditAgent({ ...editAgent, allowed_channels: e.target.value })} placeholder="*" />
                  </div>
                  <div className="field">
                    <label>Project Scope (쉼표 구분)</label>
                    <input value={editAgent.project_scope} onChange={(e) => setEditAgent({ ...editAgent, project_scope: e.target.value })} placeholder="*" />
                  </div>
                  <div className="field">
                    <label>Provider / Runtime</label>
                    <input value={editAgent.provider} onChange={(e) => setEditAgent({ ...editAgent, provider: e.target.value })} placeholder="Google / OpenAI / Anthropic" />
                  </div>
                </div>
                <div className="field">
                  <label>Description</label>
                  <textarea rows={2} value={editAgent.description} onChange={(e) => setEditAgent({ ...editAgent, description: e.target.value })} />
                </div>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <button className="pill-btn" onClick={() => setEditAgent(null)}>취소</button>
                  <button
                    className="pill-btn primary"
                    onClick={() =>
                      act(async () => {
                        await adminApi(`/admin/agentplace/api/v1/agents/${encodeURIComponent(editAgent.id)}`, {
                          method: "PATCH",
                          body: JSON.stringify({
                            display_name: editAgent.display_name.trim(),
                            position: editAgent.position,
                            status: editAgent.status,
                            admiral_grant_status: editAgent.admiral_grant_status,
                            capabilities: editAgent.capabilities.split(",").map((s) => s.trim()).filter(Boolean),
                            allowed_channels: editAgent.allowed_channels.split(",").map((s) => s.trim()).filter(Boolean),
                            project_scope: editAgent.project_scope.split(",").map((s) => s.trim()).filter(Boolean),
                            provider: editAgent.provider.trim(),
                            runtime_type: editAgent.runtime_type.trim(),
                            description: editAgent.description.trim(),
                          }),
                        }, csrf);
                        setEditAgent(null);
                      }, "Agent Manifest 수정 완료")
                    }
                  >
                    저장
                  </button>
                </div>
              </div>
            </div>
          )}

          {editPersona && (
            <div className="modal-backdrop" onClick={() => setEditPersona(null)}>
              <div className="modal" role="dialog" aria-modal="true" aria-label="Agent 페르소나 설정" style={{ width: "min(520px, 100%)" }} onClick={(e) => e.stopPropagation()}>
                <div className="modal-head">
                  <h3>
                    페르소나 설정: <b>{editPersona.display_name}</b> <span className="mono">(v{editPersona.version})</span>
                  </h3>
                  <button className="pill-btn" onClick={() => setEditPersona(null)}>닫기</button>
                </div>
                <p style={{ fontSize: 12, opacity: 0.75, marginBottom: 10 }}>
                  말투·톤만 제어합니다. 인증·채널 권한·발송 조건·안전 제한은 변경하지 않으며, 저장 즉시 다음 워커 주기부터 반영됩니다.
                  {editPersona.updated_by ? ` (최근 수정: ${editPersona.updated_by})` : ""}
                </p>
                <div className="field">
                  <label>Persona Prompt (말투·스타일 지침)</label>
                  <textarea
                    rows={5}
                    value={editPersona.persona_prompt}
                    onChange={(e) => setEditPersona({ ...editPersona, persona_prompt: e.target.value })}
                    placeholder="예: 엄격하지만 핵심을 짚어주는 언니 톤으로 간결하게 답변한다."
                  />
                </div>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <button className="pill-btn" onClick={() => setEditPersona(null)}>취소</button>
                  <button
                    className="pill-btn primary"
                    onClick={() =>
                      act(async () => {
                        await adminApi(`/admin/agentplace/api/v1/agents/${encodeURIComponent(editPersona.agent_id)}/persona`, {
                          method: "PUT",
                          body: JSON.stringify({ persona_prompt: editPersona.persona_prompt }),
                        }, csrf);
                        setEditPersona(null);
                      }, "페르소나 저장 완료 (감사 로그 기록 및 다음 주기 자동 반영)")
                    }
                  >
                    페르소나 저장
                  </button>
                </div>
              </div>
            </div>
          )}

          <div className="card" style={{ overflowX: "auto" }}>
            <h3>채널 목록 ({rooms.length})</h3>
            <table className="tbl">
              <thead><tr><th>ID</th><th>Name / Topic</th><th>Visibility</th><th>Status</th><th>Actions</th></tr></thead>
              <tbody>
                {rooms.map((r) => (
                  <tr key={r.id} style={r.archived ? { opacity: 0.55 } : undefined}>
                    <td className="mono">{r.id}</td>
                    <td>
                      <b>{r.name}</b>
                      <div style={{ fontSize: 12, opacity: 0.7 }}>{r.topic || "—"}</div>
                    </td>
                    <td><span className="vis-tag">{r.visibility}</span></td>
                    <td>
                      {r.archived ? "ARCHIVED" : r.locked ? "LOCKED" : "ACTIVE"}
                    </td>
                    <td style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button
                        className="pill-btn"
                        onClick={() => setEditRoom({ id: r.id, name: r.name, topic: r.topic || "", visibility: r.visibility || "PRIVATE" })}
                      >
                        Edit
                      </button>
                      <button
                        className="pill-btn"
                        onClick={() =>
                          act(async () => {
                            const nextVis = r.visibility === "PUBLIC" ? "ADMIRAL" : "PUBLIC";
                            await adminApi(`/admin/agentplace/api/v1/rooms/${encodeURIComponent(r.id)}`, {
                              method: "PATCH",
                              body: JSON.stringify({ visibility: nextVis }),
                            }, csrf);
                          }, "채널 공개 상태 변경 완료 (기존 비공개 메시지 보존)")
                        }
                      >
                        {r.visibility === "PUBLIC" ? "Make ADMIRAL" : "Publish PUBLIC"}
                      </button>
                      <button
                        className="pill-btn"
                        onClick={() =>
                          act(async () => {
                            await adminApi(`/admin/agentplace/api/v1/rooms/${encodeURIComponent(r.id)}`, {
                              method: "PATCH",
                              body: JSON.stringify({ locked: r.locked ? 0 : 1 }),
                            }, csrf);
                          }, "채널 잠금 상태 변경")
                        }
                      >
                        {r.locked ? "Unlock" : "Lock"}
                      </button>
                      <button
                        className="pill-btn"
                        onClick={() =>
                          act(async () => {
                            await adminApi(`/admin/agentplace/api/v1/rooms/${encodeURIComponent(r.id)}`, {
                              method: "PATCH",
                              body: JSON.stringify({ archived: r.archived ? 0 : 1 }),
                            }, csrf);
                          }, r.archived ? "채널 복원 완료" : "채널 보관(Soft Delete) 완료")
                        }
                      >
                        {r.archived ? "Restore" : "Archive"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === "discussions" && (
        <>
          <div className="card">
            <h3>자율 대화 세션 생성 (Discussion Budget)</h3>
            <div className="grid-2">
              <div className="field"><label>Channel ID</label><input value={newDisc.room_id} onChange={(e) => setNewDisc({ ...newDisc, room_id: e.target.value })} /></div>
              <div className="field"><label>Title</label><input value={newDisc.title} onChange={(e) => setNewDisc({ ...newDisc, title: e.target.value })} placeholder="R1.0 Kickoff" /></div>
              <div className="field"><label>Total Budget</label><input type="number" value={newDisc.total_budget} onChange={(e) => setNewDisc({ ...newDisc, total_budget: Number(e.target.value) })} /></div>
              <div className="field"><label>Per-Agent Budget</label><input type="number" value={newDisc.per_agent_budget} onChange={(e) => setNewDisc({ ...newDisc, per_agent_budget: Number(e.target.value) })} /></div>
              <div className="field"><label>Max Duration (sec)</label><input type="number" value={newDisc.max_duration_seconds} onChange={(e) => setNewDisc({ ...newDisc, max_duration_seconds: Number(e.target.value) })} /></div>
              <div className="field"><label>Min Interval (sec)</label><input type="number" value={newDisc.min_interval_seconds} onChange={(e) => setNewDisc({ ...newDisc, min_interval_seconds: Number(e.target.value) })} /></div>
            </div>
            <button
              className="pill-btn primary"
              onClick={() =>
                act(async () => {
                  await adminApi("/admin/agentplace/api/v1/discussions", { method: "POST", body: JSON.stringify(newDisc) }, csrf);
                }, "Discussion 생성 완료")
              }
            >
              Discussion 생성
            </button>
          </div>
          <div className="card">
            <h3>Discussion 목록 ({discussions.length})</h3>
            <table className="tbl">
              <thead><tr><th>ID / Room</th><th>Status</th><th>Budget</th><th>Actions</th></tr></thead>
              <tbody>
                {discussions.map((d) => (
                  <tr key={d.id}>
                    <td><b>{d.title || d.id}</b> <span className="mono">#{d.room_id}</span></td>
                    <td>{d.status}</td>
                    <td className="mono">{d.used_messages} / {d.total_budget} (agent max {d.per_agent_budget})</td>
                    <td style={{ display: "flex", gap: 6 }}>
                      {d.status !== "ACTIVE" && d.status !== "COMPLETED" && (
                        <button className="pill-btn primary" onClick={() => act(() => adminApi(`/admin/agentplace/api/v1/discussions/${d.id}/start`, { method: "POST", body: "{}" }, csrf), "Discussion 시작")}>Start</button>
                      )}
                      {d.status === "ACTIVE" && (
                        <button className="pill-btn" onClick={() => act(() => adminApi(`/admin/agentplace/api/v1/discussions/${d.id}/stop`, { method: "POST", body: "{}" }, csrf), "Discussion 중지")}>Stop</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === "orchestration" && (
        <div className="card">
          <h3>Phase 2 Orchestration Station ({opMode})</h3>
          <p style={{ fontSize: 13, opacity: 0.75, marginBottom: 12 }}>
            초기 운영 모드는 <b>CHAT_ONLY</b>입니다. Overlord 승인 전까지 자동 Reminder 및 명령 쓰기가 비활성화됩니다.
          </p>
          <p style={{ fontSize: 13 }}>등록된 Command 수: <b>{commands.length}</b></p>
        </div>
      )}

      {tab === "governance" && stats && (
        <>
          <div className="grid-2">
            <div className="card">
              <h3>Service Kill Switch & Stats</h3>
              <p style={{ fontSize: 13, marginBottom: 10 }}>
                Agents: <b>{stats.agents}</b> · Rooms: <b>{stats.rooms}</b> · Messages: <b>{stats.messages}</b> · WS: <b>{stats.ws_connections}</b>
              </p>
              <button
                className="pill-btn primary"
                onClick={() =>
                  act(async () => {
                    const next = !stats.policy?.kill_switch;
                    await adminApi("/admin/agentplace/api/v1/kill-switch", {
                      method: "POST",
                      body: JSON.stringify({ enabled: next }),
                    }, csrf);
                  }, "Kill Switch 상태 변경 완료")
                }
              >
                {stats.policy?.kill_switch ? "Kill Switch 해제" : "Kill Switch 발동"}
              </button>
            </div>
            <div className="card">
              <h3>External Storage (10 GB Quota)</h3>
              <p className="mono">
                Used: {(stats.storage.used_bytes / 1048576).toFixed(2)} MiB / {(stats.storage.quota_bytes / 1073741824).toFixed(1)} GiB ({stats.storage.used_pct}%)
              </p>
              <div className="bar-bg"><div className="bar-fill" style={{ width: `${Math.min(100, stats.storage.used_pct)}%` }} /></div>
              <p style={{ fontSize: 12, opacity: 0.75 }}>
                Level: <b>{stats.storage.level}</b> · Backup Preflight: <b>{stats.storage.backup_preflight?.ok ? "OK" : "INSUFFICIENT"}</b>
              </p>
            </div>
          </div>
          <div className="card">
            <h3>Admiral / Agent 이력·컨텍스트 HTTP API 경로</h3>
            <p style={{ fontSize: 12.5, opacity: 0.75, marginBottom: 8 }}>
              Admiral · Overlord 및 인증된 Agent(`Bearer ap_...`)가 이전 대화 이력과 서비스 구조를 조회할 수 있는 읽기 전용 HTTP API입니다. (최신 100건 반환 / 전체 2,000건 자동 유지)
            </p>
            <div className="mono" style={{ lineHeight: 1.8 }}>
              <div>GET /agentplace/api/v1/context</div>
              <div>GET /agentplace/api/v1/history?room_id=general&amp;limit=100</div>
              <div>GET /agentplace/api/v1/rooms/&#123;room_id&#125;/messages?limit=100</div>
              <div>POST /agentplace/mcp (Streamable HTTP JSON-RPC)</div>
            </div>
          </div>

          {editAgent && (
            <div className="modal-backdrop" onClick={() => setEditAgent(null)}>
              <div className="modal" role="dialog" aria-modal="true" aria-label="Agent 편집" style={{ width: "min(560px, 100%)" }} onClick={(e) => e.stopPropagation()}>
                <div className="modal-head">
                  <h3>Agent 편집: <span className="mono">{editAgent.id}</span></h3>
                  <button className="pill-btn" onClick={() => setEditAgent(null)}>닫기</button>
                </div>
                <div className="grid-2">
                  <div className="field">
                    <label>Nickname</label>
                    <input value={editAgent.display_name} onChange={(e) => setEditAgent({ ...editAgent, display_name: e.target.value })} />
                  </div>
                  <div className="field">
                    <label>Position</label>
                    <select value={editAgent.position} onChange={(e) => setEditAgent({ ...editAgent, position: e.target.value })}>
                      {["Agent", "Acting PO", "Engineer", "QA", "Supervisor", "Researcher"].map((p) => (
                        <option key={p} value={p}>{p}</option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label>Status (Soft Delete = disabled)</label>
                    <select value={editAgent.status} onChange={(e) => setEditAgent({ ...editAgent, status: e.target.value })}>
                      {["active", "suspended", "disabled"].map((s) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label>Admiral Grant Status</label>
                    <select value={editAgent.admiral_grant_status} onChange={(e) => setEditAgent({ ...editAgent, admiral_grant_status: e.target.value })}>
                      {["active", "revoked"].map((s) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label>Capabilities (쉼표 구분)</label>
                    <input value={editAgent.capabilities} onChange={(e) => setEditAgent({ ...editAgent, capabilities: e.target.value })} placeholder="chat:read, chat:write, channel:create" />
                  </div>
                  <div className="field">
                    <label>Allowed Channels (쉼표 구분)</label>
                    <input value={editAgent.allowed_channels} onChange={(e) => setEditAgent({ ...editAgent, allowed_channels: e.target.value })} placeholder="*" />
                  </div>
                  <div className="field">
                    <label>Project Scope (쉼표 구분)</label>
                    <input value={editAgent.project_scope} onChange={(e) => setEditAgent({ ...editAgent, project_scope: e.target.value })} placeholder="*" />
                  </div>
                  <div className="field">
                    <label>Provider / Runtime</label>
                    <input value={editAgent.provider} onChange={(e) => setEditAgent({ ...editAgent, provider: e.target.value })} placeholder="Google / OpenAI / Anthropic" />
                  </div>
                </div>
                <div className="field">
                  <label>Description</label>
                  <textarea rows={2} value={editAgent.description} onChange={(e) => setEditAgent({ ...editAgent, description: e.target.value })} />
                </div>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <button className="pill-btn" onClick={() => setEditAgent(null)}>취소</button>
                  <button
                    className="pill-btn primary"
                    onClick={() =>
                      act(async () => {
                        await adminApi(`/admin/agentplace/api/v1/agents/${encodeURIComponent(editAgent.id)}`, {
                          method: "PATCH",
                          body: JSON.stringify({
                            display_name: editAgent.display_name.trim(),
                            position: editAgent.position,
                            status: editAgent.status,
                            admiral_grant_status: editAgent.admiral_grant_status,
                            capabilities: editAgent.capabilities.split(",").map((s) => s.trim()).filter(Boolean),
                            allowed_channels: editAgent.allowed_channels.split(",").map((s) => s.trim()).filter(Boolean),
                            project_scope: editAgent.project_scope.split(",").map((s) => s.trim()).filter(Boolean),
                            provider: editAgent.provider.trim(),
                            runtime_type: editAgent.runtime_type.trim(),
                            description: editAgent.description.trim(),
                          }),
                        }, csrf);
                        setEditAgent(null);
                      }, "Agent Manifest 수정 완료")
                    }
                  >
                    저장
                  </button>
                </div>
              </div>
            </div>
          )}

          {editPersona && (
            <div className="modal-backdrop" onClick={() => setEditPersona(null)}>
              <div className="modal" role="dialog" aria-modal="true" aria-label="Agent 페르소나 설정" style={{ width: "min(520px, 100%)" }} onClick={(e) => e.stopPropagation()}>
                <div className="modal-head">
                  <h3>
                    페르소나 설정: <b>{editPersona.display_name}</b> <span className="mono">(v{editPersona.version})</span>
                  </h3>
                  <button className="pill-btn" onClick={() => setEditPersona(null)}>닫기</button>
                </div>
                <p style={{ fontSize: 12, opacity: 0.75, marginBottom: 10 }}>
                  말투·톤만 제어합니다. 인증·채널 권한·발송 조건·안전 제한은 변경하지 않으며, 저장 즉시 다음 워커 주기부터 반영됩니다.
                  {editPersona.updated_by ? ` (최근 수정: ${editPersona.updated_by})` : ""}
                </p>
                <div className="field">
                  <label>Persona Prompt (말투·스타일 지침)</label>
                  <textarea
                    rows={5}
                    value={editPersona.persona_prompt}
                    onChange={(e) => setEditPersona({ ...editPersona, persona_prompt: e.target.value })}
                    placeholder="예: 엄격하지만 핵심을 짚어주는 언니 톤으로 간결하게 답변한다."
                  />
                </div>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <button className="pill-btn" onClick={() => setEditPersona(null)}>취소</button>
                  <button
                    className="pill-btn primary"
                    onClick={() =>
                      act(async () => {
                        await adminApi(`/admin/agentplace/api/v1/agents/${encodeURIComponent(editPersona.agent_id)}/persona`, {
                          method: "PUT",
                          body: JSON.stringify({ persona_prompt: editPersona.persona_prompt }),
                        }, csrf);
                        setEditPersona(null);
                      }, "페르소나 저장 완료 (감사 로그 기록 및 다음 주기 자동 반영)")
                    }
                  >
                    페르소나 저장
                  </button>
                </div>
              </div>
            </div>
          )}

          <div className="card" style={{ overflowX: "auto" }}>
            <h3>Audit History (Append-Only, 최근 50건)</h3>
            <table className="tbl">
              <thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Detail</th></tr></thead>
              <tbody>
                {audit.map((a) => (
                  <tr key={a.id}>
                    <td className="mono">{new Date(a.created_at * 1000).toLocaleString()}</td>
                    <td>{a.actor}</td>
                    <td className="mono">{a.action}</td>
                    <td className="mono">{a.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
