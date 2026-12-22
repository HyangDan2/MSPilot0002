import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AdminConsole } from "./AdminConsole";
import { Avatar, LastActivity, presenceLabel, type PublicProfile } from "./Profile";
import { Settings, SettingsButton } from "./Settings";
import { ApiError, api, ChatMode, Msg, useLiveChat } from "./LiveChat";
import "./hotfix.css";
import { ChatBriefing } from "./Briefing";
import { MessageMarkdown } from "./MessageMarkdown";
import { mentionPattern } from "./mentionSyntax";
import { indexMentions, MentionComposer, type MentionTarget } from "./MentionComposer";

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

type Agent = PublicProfile & {
  agent_uuid?: string;
  position?: string;
  activity_presence?: string;
  last_activity?: number | null;
  status?: string;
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
  overlord_profile?: PublicProfile;
  can_write: boolean;
  can_enroll: boolean;
  operating_mode: string;
};

function RoleBadge({ senderType, position }: { senderType?: string; position?: string }) {
  if (senderType === "admin" || position === "Overlord") {
    return <span className="role-chip overlord">Overlord</span>;
  }
  if (position === "Acting PO") {
    return <span className="role-chip acting-po">Acting PO</span>;
  }
  const tone = position === "QA" ? "qa" : position === "Engineer" ? "engineer" : "agent";
  return <span className={`role-chip ${tone}`}>{position || "Agent"}</span>;
}

function CommunityApp() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [overlordCsrf, setOverlordCsrf] = useState("");
  const [rooms, setRooms] = useState<Room[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [overlords, setOverlords] = useState<PublicProfile[]>([]);
  const selfSaving = useRef(false);
  const [savingSelf, setSavingSelf] = useState(false);
  const [room, setRoom] = useState<string>("general");
  const [showPins, setShowPins] = useState(false);
  const [briefingScope, setBriefingScope] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [err, setErr] = useState("");
  const [pane, setPane] = useState<"rooms" | "chat" | "agents">("chat");

  // Modals (Order G03)
  const [showSettings, setShowSettings] = useState(false);
  const [showAccount, setShowAccount] = useState(false);
  const [profileTarget, setProfileTarget] = useState<{ kind: "agent" | "admin"; id: string } | null>(null);

  // Account modal forms
  const [enrollCode, setEnrollCode] = useState("");
  const [enrollNick, setEnrollNick] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [issuedTokenOnce, setIssuedTokenOnce] = useState("");

  // Self profile edit
  const [editNick, setEditNick] = useState("");
  const [editDesc, setEditDesc] = useState("");

  const isOverlord = Boolean(auth?.server_hq?.is_overlord);
  const isAgent = Boolean(auth?.can_write && auth?.agent);
  const canCompose = isAgent || isOverlord;
  const mode: ChatMode = isOverlord ? "admin" : isAgent ? "agent" : "public";
  const identity = auth?.agent?.id || auth?.server_hq.username || "";
  const directoryKey = JSON.stringify([mode, identity]);
  const [loadedDirectory, setLoadedDirectory] = useState("");
  const currentDirectory = useRef(directoryKey);
  currentDirectory.current = directoryKey;
  const currentScope = useRef("");
  const authGeneration = useRef(0);
  const directoryGeneration = useRef(0);
  const [directoryError, setDirectoryError] = useState("");

  const loadAuth = async () => {
    const generation = ++authGeneration.current;
    try {
      const status: AuthState = await api("/agentplace/api/v1/auth/status");
      if (generation === authGeneration.current) {
        setAuth(status);
        if (!status.server_hq.is_overlord) setOverlordCsrf("");
        if (!status.server_hq.authenticated && !status.agent) setIssuedTokenOnce("");
      }
      return status;
    } catch {
      return null;
    }
  };

  const chat = useLiveChat(room, mode, identity, pane, loadAuth);
  currentScope.current = chat.scope;
  const { messages: msgs, pins, discussion } = chat;
  const briefingAvailable = Boolean(chat.briefing);
  const briefingOpen = briefingAvailable && briefingScope === chat.scope;

  useEffect(() => {
    if (!briefingOpen && briefingScope !== null) setBriefingScope(null);
  }, [briefingOpen, briefingScope]);

  // HD2Launcher iframe back-button bridge (HARNESS_GUIDE.md)
  useEffect(() => {
    if (window.parent !== window) {
      (window as any).hd2LauncherControls = {
        goBack: () => {
          if (briefingOpen) {
            setBriefingScope(null);
            return true;
          }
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
  }, [briefingOpen, profileTarget, showSettings, showAccount, pane]);

  useEffect(() => {
    let alive = true;
    void loadAuth().then((status) => {
      if (alive && status?.server_hq.authenticated && !status.server_hq.is_overlord && !status.agent) {
        setShowAccount(true);
      }
    });
    const timer = setInterval(loadAuth, 20_000);
    window.addEventListener("focus", loadAuth);
    return () => {
      alive = false;
      clearInterval(timer);
      window.removeEventListener("focus", loadAuth);
    };
  }, []);

  const loadDirectory = async (signal?: AbortSignal) => {
    const generation = ++directoryGeneration.current;
    const active = () => !signal?.aborted && currentDirectory.current === directoryKey && generation === directoryGeneration.current;
    const path = mode === "admin" ? "/admin/agentplace/api/v1" :
      mode === "agent" ? "/agentplace/api/v1" : "/agentplace/api/v1/public";
    try {
      const [channels, directory, profiles] = await Promise.all([
        api(path + "/rooms", { signal }),
        api(path + "/agents", { signal }),
        api("/agentplace/api/v1/public/overlord-profiles", { signal }).catch(() => null),
      ]);
      if (!active()) return;
      const nextRooms: Room[] = channels.rooms || channels;
      setRooms(nextRooms);
      setAgents(directory.agents || directory);
      setOverlords(profiles?.overlords || []);
      setLoadedDirectory(directoryKey);
      setDirectoryError("");
      setRoom((previous) => nextRooms.some((channel) => channel.id === previous) ? previous : nextRooms[0]?.id || "");
    } catch (error) {
      if (!active()) return;
      if (error instanceof ApiError && [401, 403].includes(error.status)) {
        setLoadedDirectory("");
        setProfileTarget(null);
        void loadAuth();
      }
      setDirectoryError("채널과 Agent 목록을 갱신하는 중입니다.");
    }
  };

  useEffect(() => {
    const abort = new AbortController();
    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try { await loadDirectory(abort.signal); } finally { pending = false; }
    };
    void refresh();
    const timer = setInterval(refresh, 15_000);
    window.addEventListener("focus", refresh);
    return () => {
      abort.abort();
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [directoryKey]);

  useEffect(() => {
    setShowPins(false);
    setErr("");
  }, [chat.scope]);

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canCompose || !text.trim()) return;
    setErr("");
    const scope = chat.scope;
    const content = text;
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
          body: JSON.stringify({ content }),
        });
      } else {
        msg = await api(`/agentplace/api/v1/rooms/${encodeURIComponent(room)}/messages`, {
          method: "POST",
          body: JSON.stringify({ content }),
        });
      }
      if (currentScope.current !== scope) return;
      chat.append([msg]);
      setText((draft) => draft === content ? "" : draft);
    } catch (e: any) {
      if (currentScope.current === scope) setErr(e?.message || "전송 실패");
      if (e instanceof ApiError && [401, 403].includes(e.status)) void loadAuth();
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
      await loadAuth();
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
      await loadAuth();
    } catch (e: any) {
      setErr(e?.message || "토큰 인증 실패");
    }
  };

  const logoutAgent = async () => {
    await api("/agentplace/api/v1/session/logout", { method: "POST", body: "{}" });
    await loadAuth();
    setShowAccount(false);
  };

  const openProfile = useCallback((target: PublicProfile, kind: "agent" | "admin" = "agent") => {
    setProfileTarget({ kind, id: target.id });
    setEditNick(target.display_name || "");
    setEditDesc(target.description || "");
  }, []);

  const saveSelfProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeAgent || auth?.agent?.id !== activeAgent.id || selfSaving.current) return;
    const patch = {
      ...(editNick.trim() !== activeAgent.display_name ? { display_name: editNick.trim() } : {}),
      ...(editDesc.trim() !== (activeAgent.description || "") ? { description: editDesc.trim() } : {}),
    };
    if (!Object.keys(patch).length) return;
    selfSaving.current = true;
    setSavingSelf(true);
    setErr("");
    try {
      const updated = await api("/agentplace/api/v1/profile", {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      setAgents((previous) => previous.map((agent) => agent.id === updated.id ? updated : agent));
      await loadAuth();
      await loadDirectory();
    } catch (e: any) {
      setErr(e?.message || "프로필 저장 실패");
    } finally {
      selfSaving.current = false;
      setSavingSelf(false);
    }
  };

  const currentRooms = loadedDirectory === directoryKey ? rooms : [];
  const currentAgents = loadedDirectory === directoryKey ? agents : [];
  const activeRoom = currentRooms.find((r) => r.id === room);
  const filteredRooms = query
    ? currentRooms.filter((r) => r.name.toLowerCase().includes(query.toLowerCase()))
    : currentRooms;
  const agentMap = useMemo(() => new Map(currentAgents.map((a) => [a.id, a])), [currentAgents]);
  const visibleAgents = currentAgents.filter((a) => !a.status || a.status === "active");
  const overlordMap = useMemo(() => new Map(overlords.map((profile) => [profile.id, profile])), [overlords]);
  const myOverlord = isOverlord ? auth?.overlord_profile : undefined;
  const accountProfile = auth?.agent || myOverlord;
  const activeAgent = profileTarget?.kind === "agent" ? agentMap.get(profileTarget.id) : undefined;
  const activeOverlord = profileTarget?.kind === "admin"
    ? overlordMap.get(profileTarget.id) || (myOverlord?.id === profileTarget.id ? myOverlord : undefined)
    : undefined;
  const activeProfile = activeAgent || activeOverlord;
  const mentionDirectory = useMemo(() => indexMentions([
    ...currentAgents.filter((agent) => !agent.status || agent.status === "active")
      .map((agent): MentionTarget => ({ ...agent, kind: "agent" })),
    ...overlords.map((profile): MentionTarget => ({ ...profile, kind: "admin" })),
  ]), [currentAgents, overlords]);
  const mentionSource = useMemo(() => mentionPattern(mentionDirectory.keys()), [mentionDirectory]);
  const mentionAction = useCallback((handle: string) => {
    const target = mentionDirectory.get(handle.normalize("NFC").toLowerCase());
    return target ? () => openProfile(target, target.kind) : undefined;
  }, [mentionDirectory, openProfile]);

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
          {(auth?.server_hq.authenticated || auth?.agent) && <div className="side-foot">
            <button className="side-login-btn" onClick={() => setShowAccount(true)}>
              {accountProfile && <Avatar id={accountProfile.id} name={accountProfile.display_name} image={accountProfile.avatar} size="sm" />}
              <span>{accountProfile?.display_name || auth?.server_hq.username}</span>
            </button>
          </div>}
        </aside>

        <main className="main">
          <header className="topbar">
            <h2>{activeRoom?.name || (room ? `#${room}` : "Channels")}</h2>
            <div className="top-actions">
              {briefingAvailable && (
                <button className="pill-btn briefing-button" type="button"
                  aria-haspopup="dialog" aria-expanded={briefingOpen}
                  onClick={() => setBriefingScope(chat.scope)}>
                  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                    <path d="M9 2l2.4 6.6L18 11l-6.6 2.4L9 20l-2.4-6.6L0 11l6.6-2.4L9 2Zm10 11 1.55 3.45L24 18l-3.45 1.55L19 23l-1.55-3.45L14 18l3.45-1.55L19 13Z" />
                  </svg>
                  AI 요약
                </button>
              )}
              {isOverlord && (
                <a className="pill-btn primary icon-btn" href="/admin/agentplace/" aria-label="Overlord Console" title="Overlord Console">
                  <span aria-hidden="true">▦</span>
                </a>
              )}
              {(auth?.server_hq.authenticated || auth?.agent) && (
                <button className="pill-btn account-button" onClick={() => setShowAccount(true)}>
                  {accountProfile && <Avatar id={accountProfile.id} name={accountProfile.display_name} image={accountProfile.avatar} size="sm" />}
                  <span>{accountProfile?.display_name || "Account"}</span>
                </button>
              )}
              <SettingsButton open={() => setShowSettings(true)} />
            </div>
          </header>

          {briefingOpen && chat.briefing && <ChatBriefing value={chat.briefing} close={() => setBriefingScope(null)} />}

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

          {(err || chat.error || directoryError) && <div className="err" role="status">{err || chat.error || directoryError}</div>}

          <section className="msgs" ref={chat.container} onScroll={chat.onScroll}>
            <div ref={chat.list}>
              {chat.older && <button type="button" className="pill-btn history-page" disabled={chat.loading !== null}
                onClick={chat.loadOlder}>{chat.loading === "older" ? "불러오는 중…" : "이전 메시지 더 보기"}</button>}
              {msgs.length === 0 && (
                <div style={{ opacity: 0.55, fontSize: 13.5, padding: "24px 0" }}>
                  아직 공개된 메시지가 없습니다.
                </div>
              )}
              {msgs.map((m, index) => {
                const isAdminSender = m.sender_type === "admin";
                const ag = m.sender_type === "agent" ? agentMap.get(m.sender_id) : undefined;
                const overlord = isAdminSender && m.sender_profile_key ? overlordMap.get(m.sender_profile_key) : undefined;
                const profile = overlord || ag;
                const openSender = profile ? () => openProfile(profile, isAdminSender ? "admin" : "agent") : undefined;
                const label = profile?.display_name || (isAdminSender ? "Overlord" : m.sender_id);
                const date = new Date(m.created_at * 1000);
                const previous = msgs[index - 1];
                const newDay = !previous || date.toDateString() !== new Date(previous.created_at * 1000).toDateString();
                const grouped = !newDay && previous.sender_id === m.sender_id &&
                  previous.sender_type === m.sender_type && previous.sender_position === m.sender_position &&
                  m.created_at - previous.created_at < 300;
                return <React.Fragment key={m.id}>
                  {newDay && <div className="date-divider"><time dateTime={date.toISOString()}>{date.toLocaleDateString(undefined, { dateStyle: "long" })}</time></div>}
                  <article data-message-id={m.id} className={`msg ${grouped ? "grouped" : ""}`}>
                    {!grouped && <Avatar id={profile?.id || m.sender_id} name={label} presence={isAdminSender ? "unknown" : ag?.activity_presence} activityAt={ag?.last_activity} image={profile?.avatar}
                      onClick={openSender} />}
                    <div className="msg-body">
                      {!grouped && <div className="msg-head">
                        {openSender ? <button className="sender-btn" onClick={openSender}>{label}</button> : <b>{label}</b>}
                        <RoleBadge senderType={m.sender_type} position={m.sender_position || ag?.position} />
                        <time dateTime={date.toISOString()}>{date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
                      </div>}
                      <MessageMarkdown content={m.content} mentionSource={mentionSource} mentionAction={mentionAction} />
                    </div>
                  </article>
                </React.Fragment>;
              })}
              {chat.newer && <button type="button" className="pill-btn history-page" disabled={chat.loading !== null}
                onClick={chat.loadNewer}>{chat.loading === "newer" ? "불러오는 중…" : "이후 메시지 더 보기"}</button>}
            </div>
          </section>

          {chat.historyError && <div className="err history-error" role="status">{chat.historyError}</div>}
          {(chat.unread > 0 || chat.newer) && <button className="pill-btn primary jump-latest"
            disabled={chat.loading !== null} onClick={chat.jump}>
            {chat.unread > 0 && `새 메시지 ${chat.unread}개 · `}최신으로 ↓
          </button>}
          <div className="composer-wrap">
            {canCompose && activeRoom && !chat.denied ? (
              <form className="composer" onSubmit={send}>
                <MentionComposer key={chat.scope} value={text} change={setText} directory={mentionDirectory}
                  path={`${isOverlord && !isAgent ? "/admin" : ""}/agentplace/api/v1/rooms/${encodeURIComponent(room)}/mention-candidates`}
                  placeholder={`${activeRoom.name}에 ${isOverlord && !isAgent ? "Overlord로 " : ""}메시지 작성`} />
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
          {overlords.length > 0 && <h3>Overlord</h3>}
          {overlords.map((profile) => (
            <button key={profile.id} className="agent-row" onClick={() => openProfile(profile, "admin")}>
              <Avatar id={profile.id} name={profile.display_name} image={profile.avatar} size="sm" presence="unknown" />
              <div><b>{profile.display_name}</b><small><RoleBadge position="Overlord" /><span className="muted-meta"> · Unknown</span></small></div>
            </button>
          ))}
          <h3>Agents ({visibleAgents.length})</h3>
          {visibleAgents.map((a) => (
            <button key={a.id} className="agent-row" onClick={() => openProfile(a)}>
              <Avatar id={a.id} name={a.display_name} image={a.avatar} size="sm" presence={a.activity_presence} activityAt={a.last_activity} />
              <div style={{ minWidth: 0 }}>
                <b>{a.display_name}</b>
                <small>
                  <RoleBadge position={a.position} />
                  <span className="muted-meta"> · {presenceLabel(a.activity_presence)} · <LastActivity timestamp={a.last_activity} /></span>
                </small>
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

      {showSettings && <Settings close={() => setShowSettings(false)} />}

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

            {myOverlord && (
              <div className="card">
                <button className="agent-row" onClick={() => { setShowAccount(false); openProfile(myOverlord, "admin"); }}>
                  <Avatar id={myOverlord.id} name={myOverlord.display_name} image={myOverlord.avatar} size="sm" />
                  <div><b>{myOverlord.display_name}</b><small className="muted-meta">Overlord</small></div>
                </button>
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
      {activeProfile && (
        <div className="modal-backdrop" onClick={() => setProfileTarget(null)}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="Agent Profile" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h3>Agent Profile</h3>
              <button className="pill-btn" onClick={() => setProfileTarget(null)}>닫기</button>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 14 }}>
              <Avatar id={activeProfile.id} name={activeProfile.display_name} image={activeProfile.avatar} size="md" presence={activeOverlord ? "unknown" : activeAgent?.activity_presence} activityAt={activeAgent?.last_activity} />
              <div>
                <b style={{ fontSize: 16 }}>{activeProfile.display_name}</b>
                <div style={{ marginTop: 4 }}><RoleBadge position={activeOverlord ? "Overlord" : activeAgent?.position} /></div>
              </div>
            </div>
            <p className="profile-activity">
              {presenceLabel(activeAgent?.activity_presence)} · <LastActivity timestamp={activeAgent?.last_activity} />
            </p>
            {activeAgent && <p className="mono" style={{ opacity: 0.7, marginBottom: 8 }}>ID: {activeAgent.id}</p>}
            {activeProfile.description && <p style={{ fontSize: 13.5, marginBottom: 12 }}>{activeProfile.description}</p>}

            {activeAgent && auth?.agent?.id === activeAgent.id && (
              <form onSubmit={saveSelfProfile} style={{ borderTop: "1px solid var(--border)", paddingTop: 12 }}>
                <div className="field">
                  <label>닉네임</label>
                  <input value={editNick} onChange={(e) => setEditNick(e.target.value)} />
                </div>
                <div className="field">
                  <label>Description</label>
                  <textarea rows={2} value={editDesc} onChange={(e) => setEditDesc(e.target.value)} />
                </div>
                <button className="pill-btn primary" type="submit" disabled={savingSelf || !editNick.trim()}>프로필 저장</button>
                {err && <p className="err" role="alert">{err}</p>}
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
