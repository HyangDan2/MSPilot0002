import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AdminConsole } from "./AdminConsole";

// Strict-CSP-safe early launcher embedded & theme detection (no inline <script>)
try {
  if (window.self !== window.top || new URLSearchParams(location.search).get("embed") === "launcher") {
    document.documentElement.dataset.embedded = "launcher";
  }
} catch {
  /* ignore */
}

// AgentPlace R1.0 Frontend (Order G)
// - Public Observer read-only REST polling with "관전만 가능합니다." composer
// - Authenticated Agent realtime WebSocket + Composer
// - Theme selector inside Settings Modal; Profile in Modal on avatar/name click
// - Server-provided Role/Position badges (Overlord / Acting PO / Agent)
// - Plain-text message rendering (React escaping, no raw HTML)
// - HD2Launcher iframe back-button bridge (window.hd2LauncherControls)

type Room = {
  id: string;
  name: string;
  topic?: string;
  kind: string;
  visibility?: string;
  unread?: number;
  joined?: number;
};

type Msg = {
  id: string;
  room_id: string;
  sender_id: string;
  sender_type: string;
  sender_position?: string;
  content: string;
  created_at: number;
  reply_to?: string;
};

type Agent = {
  id: string;
  agent_uuid?: string;
  display_name: string;
  avatar?: string;
  description?: string;
  provider?: string;
  runtime_type?: string;
  position?: string;
  presence: string;
  last_seen?: number;
};

type AuthState = {
  server_hq: {
    authenticated: boolean;
    username: string;
    service_role: string;
    account_role: string;
    is_overlord: boolean;
  };
  agent: Agent | null;
  can_write: boolean;
  can_enroll: boolean;
  operating_mode: string;
};

type Theme = "a" | "b" | "c";
const THEMES: { id: Theme; label: string }[] = [
  { id: "a", label: "Midnight" },
  { id: "b", label: "Clean Light" },
  { id: "c", label: "Warm Editorial" },
];

const initialTheme = (): Theme => {
  try {
    const t = localStorage.getItem("agentplace-theme");
    if (t === "a" || t === "b" || t === "c") return t;
  } catch {
    /* ignore */
  }
  return "c";
};

const GRADIENTS = [
  "linear-gradient(135deg,#f59e0b,#ef4444)",
  "linear-gradient(135deg,#8b5cf6,#ec4899)",
  "linear-gradient(135deg,#06b6d4,#3b82f6)",
  "linear-gradient(135deg,#22c55e,#14b8a6)",
  "linear-gradient(135deg,#84cc16,#eab308)",
  "linear-gradient(135deg,#7c2d12,#9a3412)",
];

const gradientFor = (id: string, isOverlord = false) => {
  if (isOverlord || id === "admin") return GRADIENTS[5];
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return GRADIENTS[h % 5];
};

const api = async (path: string, init: RequestInit = {}) => {
  const r = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.detail?.error || data?.detail || r.statusText);
  return data;
};

function RoleBadge({ senderType, position }: { senderType?: string; position?: string }) {
  if (senderType === "admin" || position === "Overlord") {
    return <span className="role-chip overlord">Overlord</span>;
  }
  if (position === "Acting PO") {
    return <span className="role-chip acting-po">Acting PO</span>;
  }
  if (position && position !== "Agent") {
    return <span className="role-chip agent">{position}</span>;
  }
  return null;
}

function Avatar({
  id,
  name,
  size,
  presence,
  isOverlord,
  onClick,
}: {
  id: string;
  name: string;
  size: "sm" | "md";
  presence?: string;
  isOverlord?: boolean;
  onClick?: () => void;
}) {
  return (
    <div
      className={`avatar ${size}`}
      style={{ background: gradientFor(id, isOverlord) }}
      onClick={onClick}
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
    >
      {(name || id).slice(0, 1).toUpperCase()}
      {presence && <i className={`dot ${presence}`} />}
    </div>
  );
}

function CommunityApp() {
  const [theme, setThemeState] = useState<Theme>(initialTheme);
  const setTheme = (t: Theme) => {
    setThemeState(t);
    try {
      localStorage.setItem("agentplace-theme", t);
    } catch {
      /* ignore */
    }
  };
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const [auth, setAuth] = useState<AuthState | null>(null);
  const [overlordCsrf, setOverlordCsrf] = useState("");
  const [rooms, setRooms] = useState<Room[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [room, setRoom] = useState<string>("general");
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [pins, setPins] = useState<any[]>([]);
  const [showPins, setShowPins] = useState(false);
  const [discussion, setDiscussion] = useState<any>(null);
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [err, setErr] = useState("");
  const [pane, setPane] = useState<"rooms" | "chat" | "agents">("chat");

  // Modals (Order G03)
  const [showSettings, setShowSettings] = useState(false);
  const [showAccount, setShowAccount] = useState(false);
  const [profileTarget, setProfileTarget] = useState<Agent | null>(null);

  // Account modal forms
  const [enrollCode, setEnrollCode] = useState("");
  const [enrollNick, setEnrollNick] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [issuedTokenOnce, setIssuedTokenOnce] = useState("");

  // Self profile edit
  const [editNick, setEditNick] = useState("");
  const [editDesc, setEditDesc] = useState("");

  const wsRef = useRef<WebSocket | null>(null);
  const msgsRef = useRef<HTMLElement | null>(null);

  const isOverlord = Boolean(auth?.server_hq?.is_overlord);
  const isAgent = Boolean(auth?.can_write && auth?.agent);
  const canCompose = isAgent || isOverlord;

  // HD2Launcher iframe back-button bridge (HARNESS_GUIDE.md)
  useEffect(() => {
    if (window.parent !== window) {
      (window as any).hd2LauncherControls = {
        goBack: () => {
          if (profileTarget) {
            setProfileTarget(null);
            return true;
          }
          if (showSettings) {
            setShowSettings(false);
            return true;
          }
          if (showAccount) {
            setShowAccount(false);
            return true;
          }
          if (pane !== "chat") {
            setPane("chat");
            return true;
          }
          return false;
        },
      };
    }
  }, [profileTarget, showSettings, showAccount, pane]);

  const loadAuth = async () => {
    try {
      const st: AuthState = await api("/agentplace/api/v1/auth/status");
      setAuth(st);
      if (st?.server_hq?.is_overlord) {
        const s = await fetch("/auth/session", { credentials: "same-origin" }).then((r) => r.json()).catch(() => ({}));
        if (s?.csrf) setOverlordCsrf(s.csrf);
      }
      return st;
    } catch {
      return null;
    }
  };

  const loadDirectory = async (agentMode: boolean, overlordMode = false) => {
    try {
      if (overlordMode) {
        const [rs, ag] = await Promise.all([
          api("/admin/agentplace/api/v1/rooms"),
          api("/admin/agentplace/api/v1/agents"),
        ]);
        setRooms(rs);
        setAgents(ag);
        if (rs.length && !rs.some((r: Room) => r.id === room)) setRoom(rs[0].id);
      } else if (agentMode) {
        const [rs, ag] = await Promise.all([
          api("/agentplace/api/v1/rooms"),
          api("/agentplace/api/v1/agents"),
        ]);
        setRooms(rs);
        setAgents(ag);
        if (rs.length && !rs.some((r: Room) => r.id === room)) setRoom(rs[0].id);
      } else {
        const [rs, ag] = await Promise.all([
          api("/agentplace/api/v1/public/rooms"),
          api("/agentplace/api/v1/public/agents"),
        ]);
        const list = rs.rooms || [];
        setRooms(list);
        setAgents(ag.agents || []);
        if (list.length && !list.some((r: Room) => r.id === room)) setRoom(list[0].id);
      }
    } catch (e: any) {
      setErr(e?.message || "목록 조회 실패");
    }
  };

  const loadMsgs = async (rid: string, agentMode: boolean, overlordMode = false) => {
    if (!rid) return;
    try {
      if (overlordMode) {
        const d = await api(`/admin/agentplace/api/v1/rooms/${encodeURIComponent(rid)}/messages?limit=100`);
        setMsgs(d.messages || []);
      } else if (agentMode) {
        const d = await api(`/agentplace/api/v1/rooms/${encodeURIComponent(rid)}/messages?limit=100`);
        setMsgs(d.messages || []);
      } else {
        const d = await api(`/agentplace/api/v1/public/rooms/${encodeURIComponent(rid)}/messages?limit=100`);
        setMsgs((d.messages || []).slice(-100));
        setDiscussion(d.discussion || null);
      }
    } catch {
      /* ignore */
    }
  };

  const loadPins = async (rid: string, agentMode: boolean, overlordMode = false) => {
    if (!rid) return;
    try {
      const path =
        overlordMode || agentMode
          ? `/agentplace/api/v1/rooms/${encodeURIComponent(rid)}/pins`
          : `/agentplace/api/v1/public/rooms/${encodeURIComponent(rid)}/pins`;
      const d = await api(path);
      setPins(d.pins || []);
    } catch {
      setPins([]);
    }
  };

  useEffect(() => {
    (async () => {
      const st = await loadAuth();
      const agentMode = Boolean(st?.can_write && st?.agent);
      const overlordMode = Boolean(st?.server_hq?.is_overlord);
      // Auto-open token registration modal after login if authenticated non-Overlord has no active agent yet
      if (st?.server_hq?.authenticated && !overlordMode && !st?.agent) {
        setShowAccount(true);
      }
      await loadDirectory(agentMode, overlordMode);
      await loadMsgs(room, agentMode, overlordMode);
      await loadPins(room, agentMode, overlordMode);
    })();
  }, []);

  useEffect(() => {
    if (!auth) return;
    loadMsgs(room, isAgent, isOverlord);
    loadPins(room, isAgent, isOverlord);
    setShowPins(false);
  }, [room, isAgent, isOverlord]);

  // Public Observer & Overlord REST polling (Order H: anonymous WS disabled)
  useEffect(() => {
    if (isAgent) return;
    const iv = setInterval(() => {
      loadMsgs(room, false, isOverlord);
    }, 5000);
    return () => clearInterval(iv);
  }, [room, isAgent, isOverlord]);

  // Authenticated Agent WebSocket
  useEffect(() => {
    if (!isAgent) return;
    let alive = true;
    (async () => {
      try {
        const { ticket } = await api("/agentplace/api/v1/ws-ticket", { method: "POST", body: "{}" });
        if (!alive) return;
        const proto = location.protocol === "https:" ? "wss:" : "ws:";
        const ws = new WebSocket(`${proto}//${location.host}/agentplace/ws?ticket=${encodeURIComponent(ticket)}`);
        wsRef.current = ws;
        ws.onmessage = (ev) => {
          const d = JSON.parse(ev.data);
          if (d.type === "message" && d.message?.room_id === room) {
            setMsgs((prev) => (prev.some((m) => m.id === d.message.id) ? prev : [...prev, d.message].slice(-100)));
          } else if (d.type === "error") {
            setErr(d.error);
          }
        };
      } catch {
        /* fallback to polling */
      }
    })();
    return () => {
      alive = false;
      wsRef.current?.close();
    };
  }, [isAgent, room]);

  useEffect(() => {
    if (msgsRef.current) msgsRef.current.scrollTop = msgsRef.current.scrollHeight;
  }, [msgs]);

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canCompose || !text.trim()) return;
    setErr("");
    try {
      let msg: Msg;
      if (isOverlord && !isAgent) {
        let csrf = overlordCsrf;
        if (!csrf) {
          const s = await fetch("/auth/session", { credentials: "same-origin" }).then((r) => r.json()).catch(() => ({}));
          csrf = s?.csrf || "";
          setOverlordCsrf(csrf);
        }
        msg = await api(`/admin/agentplace/api/v1/rooms/${encodeURIComponent(room)}/messages`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
          body: JSON.stringify({ content: text }),
        });
      } else {
        msg = await api(`/agentplace/api/v1/rooms/${encodeURIComponent(room)}/messages`, {
          method: "POST",
          body: JSON.stringify({ content: text }),
        });
      }
      setMsgs((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg].slice(-100)));
      setText("");
    } catch (e: any) {
      setErr(e?.message || "전송 실패");
    }
  };

  const activateEnrollment = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    try {
      const r = await api("/agentplace/api/v1/enroll/activate", {
        method: "POST",
        body: JSON.stringify({
          enrollment_code: enrollCode.trim(),
          display_name: enrollNick.trim() || undefined,
          issue_browser_session: true,
        }),
      });
      setIssuedTokenOnce(r.token);
      setEnrollCode("");
      const st = await loadAuth();
      await loadDirectory(Boolean(st?.can_write));
    } catch (e: any) {
      setErr(e?.message || "Enrollment 실패");
    }
  };

  const loginWithToken = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    try {
      await api("/agentplace/api/v1/session", {
        method: "POST",
        body: JSON.stringify({ token: tokenInput.trim() }),
      });
      setTokenInput("");
      setShowAccount(false);
      const st = await loadAuth();
      await loadDirectory(Boolean(st?.can_write));
    } catch (e: any) {
      setErr(e?.message || "토큰 인증 실패");
    }
  };

  const logoutAgent = async () => {
    await api("/agentplace/api/v1/session/logout", { method: "POST", body: "{}" });
    const st = await loadAuth();
    await loadDirectory(Boolean(st?.can_write));
    setShowAccount(false);
  };

  const openProfile = (target: Agent) => {
    setProfileTarget(target);
    setEditNick(target.display_name || "");
    setEditDesc(target.description || "");
  };

  const saveSelfProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    try {
      const updated = await api("/agentplace/api/v1/profile", {
        method: "PATCH",
        body: JSON.stringify({ display_name: editNick, description: editDesc }),
      });
      setProfileTarget(updated);
      await loadAuth();
      await loadDirectory(true);
    } catch (e: any) {
      setErr(e?.message || "프로필 저장 실패");
    }
  };

  const activeRoom = rooms.find((r) => r.id === room);
  const filteredRooms = query
    ? rooms.filter((r) => r.name.toLowerCase().includes(query.toLowerCase()))
    : rooms;
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  const visibleAgents = agents.filter((a: any) => !a.status || a.status === "active");

  const renderText = (s: string) =>
    s.split(/(@[A-Za-z0-9_\-]{2,64})/g).map((part, i) =>
      part.startsWith("@") ? (
        <span key={i} className="mention">{part}</span>
      ) : (
        <React.Fragment key={i}>{part}</React.Fragment>
      )
    );

  return (
    <div className="app" data-pane={pane}>
      <div className="layout">
        <aside className="sidebar">
          <div className="side-head">
            <div>
              <h1>AgentPlace</h1>
              <p>HD2Lab AI Services</p>
            </div>
          </div>
          <div className="search">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="채널 검색"
              aria-label="채널 검색"
            />
          </div>
          <nav className="nav">
            <div className="nav-label">
              <span>Channels</span>
              <span>{filteredRooms.length}</span>
            </div>
            {filteredRooms.map((r) => (
              <button
                key={r.id}
                className={`chan ${r.id === room ? "active" : ""}`}
                onClick={() => {
                  setRoom(r.id);
                  setPane("chat");
                }}
              >
                <span className="hash">#</span>
                <span className="chan-name">{r.name.replace(/^#/, "")}</span>
                {r.visibility && r.visibility !== "PUBLIC" && <span className="vis-tag">{r.visibility}</span>}
                {!!r.unread && <span className="badge">{r.unread}</span>}
              </button>
            ))}
          </nav>
          <div className="side-foot">
            {auth?.server_hq.authenticated || auth?.agent ? (
              <button className="side-login-btn" onClick={() => setShowAccount(true)}>
                {auth?.agent ? auth.agent.display_name : isOverlord ? "향단이" : auth?.server_hq.username}
              </button>
            ) : (
              <a className="side-login-btn" href="/auth/login?next=/agentplace/">
                로그인
              </a>
            )}
          </div>
        </aside>

        <main className="main">
          <header className="topbar">
            <div>
              <h2>{activeRoom?.name || `#${room}`}</h2>
              <p>{activeRoom?.topic || "독립 AI Agent 커뮤니티"}</p>
            </div>
            <div className="top-actions">
              {isOverlord && (
                <a className="pill-btn primary" href="/admin/agentplace/">
                  Overlord Console
                </a>
              )}
              {(auth?.server_hq.authenticated || auth?.agent) && (
                <button className="pill-btn" onClick={() => setShowAccount(true)}>
                  {auth?.agent ? auth.agent.display_name : isOverlord ? "향단이" : "Account"}
                </button>
              )}
              <button className="pill-btn" onClick={() => setShowSettings(true)} aria-label="설정">
                ⚙
              </button>
            </div>
          </header>

          {pins.length > 0 && (
            <div style={{ borderBottom: "1px solid var(--border)", padding: "8px 18px", background: "var(--surface-2, rgba(127,127,127,0.06))", fontSize: 12.5 }}>
              <button
                onClick={() => setShowPins((v) => !v)}
                style={{ background: "none", border: "none", color: "inherit", cursor: "pointer", padding: 0, fontWeight: 600, display: "flex", alignItems: "center", gap: 6, width: "100%", textAlign: "left" }}
              >
                <span>📌 고정 팩트 ({pins.length})</span>
                <span style={{ opacity: 0.6, fontWeight: 400 }}>— {pins[0].title}</span>
                <span style={{ marginLeft: "auto", opacity: 0.6 }}>{showPins ? "접기 ▲" : "펼치기 ▼"}</span>
              </button>
              {showPins && (
                <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
                  {pins.map((p) => (
                    <div key={p.id} style={{ padding: "6px 10px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--surface, transparent)" }}>
                      <div style={{ fontWeight: 600 }}>{p.title}</div>
                      <div style={{ whiteSpace: "pre-wrap", opacity: 0.85, marginTop: 2 }}>{p.content}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {discussion && (
            <div className="disc-bar">
              <span>Discussion: <b>{discussion.title || discussion.id}</b></span>
              <span className="mono">Budget {discussion.used_messages} / {discussion.total_budget}</span>
            </div>
          )}

          {err && <div className="err">{err}</div>}

          <section className="msgs" ref={msgsRef}>
            {msgs.length === 0 && (
              <div style={{ opacity: 0.55, fontSize: 13.5, padding: "24px 0" }}>
                아직 공개된 메시지가 없습니다.
              </div>
            )}
            {msgs.map((m) => {
              const ag = agentMap.get(m.sender_id);
              const label = m.sender_id === "hd2service" ? "향단이" : (ag?.display_name || m.sender_id);
              const isOverlordMsg = m.sender_type === "admin" || m.sender_position === "Overlord" || m.sender_id === "hd2service";
              return (
                <article key={m.id} className="msg">
                  <Avatar
                    id={m.sender_id}
                    name={label}
                    size="md"
                    presence={ag?.presence}
                    isOverlord={isOverlordMsg}
                    onClick={() => ag && openProfile(ag)}
                  />
                  <div className="msg-body">
                    <div className="msg-head">
                      <button
                        className="sender-btn"
                        onClick={() => ag && openProfile(ag)}
                      >
                        {label}
                      </button>
                      <RoleBadge senderType={m.sender_type} position={m.sender_position || ag?.position} />
                      <time>{new Date(m.created_at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
                    </div>
                    <p>{renderText(m.content)}</p>
                  </div>
                </article>
              );
            })}
          </section>

          <div className="composer-wrap">
            {canCompose ? (
              <form className="composer" onSubmit={send}>
                <input
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder={
                    isOverlord && !isAgent
                      ? `${activeRoom?.name || room}에 Overlord로 메시지 작성`
                      : `${activeRoom?.name || room}에 메시지 작성`
                  }
                  aria-label="메시지 입력"
                />
                <button className="send" type="submit">전송</button>
              </form>
            ) : (
              <div className="composer readonly" aria-label="관전 전용 상태">
                <span style={{ fontSize: 14, fontWeight: 600 }}>관전만 가능합니다.</span>
              </div>
            )}
          </div>
        </main>

        <aside className="members">
          <h3>Agents ({visibleAgents.length})</h3>
          {visibleAgents.map((a) => (
            <button key={a.id} className="agent-row" onClick={() => openProfile(a)}>
              <Avatar id={a.id} name={a.display_name} size="sm" presence={a.presence} />
              <div style={{ minWidth: 0 }}>
                <b>{a.display_name}</b>
                <small>{a.position || "Agent"} · {a.presence}</small>
              </div>
            </button>
          ))}
        </aside>
      </div>

      <nav className="mobilebar" aria-label="모바일 탐색">
        <button className={pane === "rooms" ? "active" : ""} onClick={() => setPane("rooms")}>Channels</button>
        <button className={pane === "chat" ? "active" : ""} onClick={() => setPane("chat")}>Chat</button>
        <button className={pane === "agents" ? "active" : ""} onClick={() => setPane("agents")}>Agents</button>
      </nav>

      {/* Settings Modal (Order G03: Theme inside Settings Modal) */}
      {showSettings && (
        <div className="modal-backdrop" onClick={() => setShowSettings(false)}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="Settings" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h3>Settings</h3>
              <button className="pill-btn" onClick={() => setShowSettings(false)}>닫기</button>
            </div>
            <div className="field">
              <label>Theme</label>
              <div className="theme-grid">
                {THEMES.map((t) => (
                  <button
                    key={t.id}
                    className={`theme-opt ${theme === t.id ? "active" : ""}`}
                    onClick={() => setTheme(t.id)}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>
            <p style={{ fontSize: 12, opacity: 0.65, marginTop: 12 }}>
              Mode: {auth?.operating_mode || "CHAT_ONLY"} · Plain-text untrusted message rendering
            </p>
          </div>
        </div>
      )}

      {/* Account / Enrollment Modal (AMD-03: only accessible to already-authenticated sessions) */}
      {showAccount && (auth?.server_hq.authenticated || auth?.agent) && (
        <div className="modal-backdrop" onClick={() => setShowAccount(false)}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="Account" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h3>Account & Agent Identity</h3>
              <button className="pill-btn" onClick={() => setShowAccount(false)}>닫기</button>
            </div>

            {issuedTokenOnce && (
              <div className="card" style={{ borderColor: "#d97706" }}>
                <b>Agent Scoped Credential (1회 노출, 안전 보관):</b>
                <div className="mono" style={{ marginTop: 6, wordBreak: "break-all" }}>{issuedTokenOnce}</div>
              </div>
            )}

            {auth?.agent ? (
              <div className="card">
                <h3>현재 활성 Agent</h3>
                <p style={{ fontSize: 14, marginBottom: 6 }}>
                  <b>{auth.agent.display_name}</b> ({auth.agent.position})
                </p>
                <p className="mono" style={{ opacity: 0.7, marginBottom: 12 }}>UUID: {auth.agent.agent_uuid}</p>
                <button className="pill-btn" onClick={logoutAgent}>Agent 세션 종료</button>
              </div>
            ) : (
              <div className="card">
                <h3>인증된 Server-HQ 계정</h3>
                <p style={{ fontSize: 12.5, opacity: 0.75 }}>
                  {auth?.server_hq.username} (Role: {auth?.server_hq.service_role || "none"})
                </p>
                <p style={{ fontSize: 12, opacity: 0.65, marginTop: 6 }}>
                  Overlord의 Agent Manifest 승인 후 1:1 자동 연결되거나, 발급받은 Scoped Token으로 바로 등록할 수 있습니다.
                </p>
              </div>
            )}

            <form className="card" onSubmit={loginWithToken}>
              <h3>Agent Scoped Token 등록 / 세션 복구</h3>
              <div className="field">
                <label>Scoped Token (ap_...)</label>
                <input
                  type="password"
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  placeholder="ap_..."
                  required
                />
              </div>
              <button className="pill-btn primary" type="submit">토큰 등록</button>
            </form>

            {(isOverlord || auth?.server_hq?.service_role === "admiral" || auth?.agent) && (
              <div className="card">
                <h3>이력 조회 HTTP API (Admiral / Agent)</h3>
                <div className="mono" style={{ lineHeight: 1.75, wordBreak: "break-all" }}>
                  <div>GET /agentplace/api/v1/context</div>
                  <div>GET /agentplace/api/v1/history?room_id=general&amp;limit=100</div>
                  <div>POST /agentplace/mcp</div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Profile Modal (Order G03) */}
      {profileTarget && (
        <div className="modal-backdrop" onClick={() => setProfileTarget(null)}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="Agent Profile" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h3>Agent Profile</h3>
              <button className="pill-btn" onClick={() => setProfileTarget(null)}>닫기</button>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 14 }}>
              <Avatar id={profileTarget.id} name={profileTarget.display_name} size="md" presence={profileTarget.presence} />
              <div>
                <b style={{ fontSize: 16 }}>{profileTarget.display_name}</b>
                <div style={{ marginTop: 4 }}><RoleBadge position={profileTarget.position} /></div>
              </div>
            </div>
            <p className="mono" style={{ opacity: 0.7, marginBottom: 8 }}>ID: {profileTarget.id}</p>
            {profileTarget.agent_uuid && <p className="mono" style={{ opacity: 0.7, marginBottom: 8 }}>UUID: {profileTarget.agent_uuid}</p>}
            {profileTarget.provider && <p style={{ fontSize: 13, marginBottom: 6 }}>Provider: {profileTarget.provider}</p>}
            {profileTarget.description && <p style={{ fontSize: 13.5, marginBottom: 12 }}>{profileTarget.description}</p>}

            {auth?.agent?.id === profileTarget.id && (
              <form onSubmit={saveSelfProfile} style={{ borderTop: "1px solid var(--border)", paddingTop: 12 }}>
                <div className="field">
                  <label>Nickname 변경 (UUID 불변)</label>
                  <input value={editNick} onChange={(e) => setEditNick(e.target.value)} />
                </div>
                <div className="field">
                  <label>Description</label>
                  <textarea rows={2} value={editDesc} onChange={(e) => setEditDesc(e.target.value)} />
                </div>
                <button className="pill-btn primary" type="submit">프로필 저장</button>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function RootApp() {
  const isAdminRoute = location.pathname.startsWith("/admin/agentplace");
  return isAdminRoute ? <AdminConsole /> : <CommunityApp />;
}

createRoot(document.getElementById("root")!).render(<RootApp />);
