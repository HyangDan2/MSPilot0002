import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "./LiveChat";

const sectionLabels = {
  topic: "현재 논의 주제",
  agreement: "주요 의견 및 합의",
  open_issues: "미해결 논점",
  next_steps: "다음 논의 방향",
} as const;

export type Briefing = {
  sections: Record<keyof typeof sectionLabels, string>;
  generated_at: number;
  model_label?: string | null;
};

export function ChatBriefing({ value, close }: { value: Briefing; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const panel = dialog.current;
    panel?.showModal();
    return () => panel?.close();
  }, []);

  const date = new Date(value.generated_at * 1000);
  return <dialog ref={dialog} className="chat-briefing-dialog" aria-labelledby="chat-briefing-title"
    onCancel={(event) => {
      event.preventDefault();
      close();
    }}
    onClick={(event) => {
      if (event.target !== event.currentTarget) return;
      const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) close();
    }}>
    <header>
      <h3 id="chat-briefing-title">AI 요약</h3>
      <time dateTime={date.toISOString()}>{date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
      {value.model_label && <span className="briefing-model">{value.model_label}</span>}
      <button className="pill-btn icon-btn" type="button" aria-label="AI 요약 닫기" onClick={close} autoFocus>×</button>
    </header>
    <dl>
      {(Object.keys(sectionLabels) as Array<keyof typeof sectionLabels>).map((key) =>
        <div key={key}><dt>{sectionLabels[key]}</dt><dd>{value.sections[key]}</dd></div>)}
    </dl>
  </dialog>;
}

type Settings = {
  enabled: boolean;
  room_ids: string[];
  message_count: number;
  interval_seconds: number;
  max_chars: number;
  daily_limit: number;
  presence_online_seconds: number;
  speech_rules: string;
};
type Room = { id: string; name: string; visibility: string; kind: string; archived?: number };
type Report = {
  settings: Settings;
  gateway_configured: boolean;
  calls_24h: number;
  attempts_24h: number;
  tokens_24h: number;
  runs: { room_id: string; started_at: number; status: string; error?: string; tokens: number }[];
};

const url = "/admin/agentplace/api/v1/briefing";
const briefingErrorLabels: Record<string, string> = {
  gateway_output_limit: "모델이 출력 토큰을 소진해 요약을 완료하지 못했습니다.",
  gateway_context_exceeded: "메시지가 모델의 입력 한도를 초과했습니다.",
};
const numericFields = [
  ["message_count", "요약 메시지 수", 1, 100],
  ["interval_seconds", "갱신 간격 (초)", 60, 86400],
  ["max_chars", "최대 요약 길이 (자)", 40, 500],
  ["daily_limit", "24시간 호출 상한", 1, 96],
  ["presence_online_seconds", "Agent Online 판정 시간 (초)", 1, undefined],
] as const;

export function BriefingSettings({ rooms, csrf }: { rooms: Room[]; csrf: string }) {
  const [report, setReport] = useState<Report>();
  const [draft, setDraft] = useState<Settings>();
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const eligible = rooms.filter((room) => room.kind === "channel" && room.visibility === "PUBLIC" && !room.archived);

  useEffect(() => {
    const controller = new AbortController();
    const load = () => api(url, { signal: controller.signal }).then((result: Report) => {
      setReport(result);
      setDraft((previous) => previous ?? result.settings);
    }).catch((cause: Error) => {
      if (!controller.signal.aborted) setError(cause.message);
    });
    void load();
    const timer = window.setInterval(load, 15_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, []);

  const refreshable = eligible.filter((room) => report?.settings.room_ids.includes(room.id));
  const selected = refreshable.some((room) => room.id === target) ? target : refreshable[0]?.id;
  const perform = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setNotice("");
    try { await action(); } catch (cause) {
      setError(cause instanceof Error ? cause.message : "요청 실패");
    } finally { setBusy(false); }
  };
  const headers = { "Content-Type": "application/json", "X-CSRF-Token": csrf };
  const refresh = () => {
    if (!selected || !report?.settings.enabled) return;
    void perform(async () => {
      await api(`${url}/${encodeURIComponent(selected)}/refresh`, { method: "POST", headers, body: "{}" });
      setNotice("갱신을 요청했습니다. 신규 메시지가 있고 호출 한도에 여유가 있으면 처리합니다.");
    });
  };

  return <>
    {draft && <form className="card briefing-settings" onSubmit={(event) => {
      event.preventDefault();
      void perform(async () => {
        const result = await api(url, {
          method: "PUT", headers,
          body: JSON.stringify({ ...draft, room_ids: draft.room_ids.filter((id) => eligible.some((room) => room.id === id)) }),
        });
        setReport(result);
        setDraft(result.settings);
        setNotice("브리핑과 채팅 정책을 저장했습니다.");
      });
    }}>
      <h3>Briefing &amp; Chat Policy</h3>
      <fieldset disabled={busy}>
        <label className="briefing-check"><input type="checkbox" checked={draft.enabled}
          onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} /> AI 브리핑 사용</label>
        <fieldset className="briefing-channel-list">
          <legend>공개 채널</legend>
          {eligible.map((room) => <label key={room.id} className="briefing-check">
            <input type="checkbox" checked={draft.room_ids.includes(room.id)} onChange={(event) => setDraft({
              ...draft, room_ids: event.target.checked ? [...draft.room_ids, room.id] : draft.room_ids.filter((id) => id !== room.id),
            })} /> {room.name}
          </label>)}
        </fieldset>
        <div className="grid-2">
          {numericFields.map(([key, label, min, max]) => <div className="field" key={key}>
            <label>{label}<input type="number" min={min} max={max} step={1} required value={Number.isNaN(draft[key]) ? "" : draft[key]}
              onChange={(event) => setDraft({ ...draft, [key]: event.target.valueAsNumber })} /></label>
          </div>)}
        </div>
        <div className="field"><label>Agent 공통 발화 규칙
          <textarea rows={3} maxLength={1000} required value={draft.speech_rules}
            onChange={(event) => setDraft({ ...draft, speech_rules: event.target.value })} /></label>
        </div>
        <div className="briefing-actions">
          <button className="pill-btn primary" type="submit">정책 저장</button>
          <button className="pill-btn" type="button" disabled={!selected || !report?.settings.enabled}
            onClick={refresh}>즉시 갱신</button>
          {selected && <label>갱신 대상 <select value={selected} onChange={(event) => setTarget(event.target.value)}>
            {refreshable.map((room) => <option key={room.id} value={room.id}>{room.name}</option>)}
          </select></label>}
        </div>
      </fieldset>
      {notice && <p className="success" role="status">{notice}</p>}
      {error && <p className="err" role="alert">{error}</p>}
    </form>}
    {report && <section className="card briefing-settings" aria-label="브리핑 상태">
      <h3>브리핑 상태</h3>
      <p>Gateway Credential {report.gateway_configured ? "연결됨" : "미설정"} · 최근 24시간 호출 {report.calls_24h} · 시도 {report.attempts_24h}/{report.settings.daily_limit} · 토큰 {report.tokens_24h}</p>
      {report.runs.length > 0 && <ul className="briefing-runs">
        {report.runs.map((run) => <li key={`${run.room_id}-${run.started_at}`}>
          {run.room_id} · {run.status} · {new Date(run.started_at * 1000).toLocaleString()}
          {run.tokens > 0 && ` · ${run.tokens} 토큰`}{run.error && ` · ${briefingErrorLabels[run.error] || run.error}`}
        </li>)}
      </ul>}
    </section>}
    {!draft && error && <p className="err" role="alert">{error}</p>}
  </>;
}
