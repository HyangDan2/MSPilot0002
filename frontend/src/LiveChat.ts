import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { Briefing } from "./Briefing";

export type Msg = {
  id: string;
  room_id: string;
  sender_id: string;
  sender_type: string;
  sender_profile_key?: string;
  sender_position?: string;
  content: string;
  created_at: number;
  reply_to?: string;
};

export type ChatMode = "public" | "agent" | "admin";
export const api = async (path: string, init: RequestInit = {}) => {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reason = data?.detail?.error || data?.detail;
    throw new ApiError(response.status, typeof reason === "string" ? reason : response.statusText);
  }
  return data;
};

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

type RoomData = { scope: string; messages: Msg[]; pins: any[]; discussion: any; briefing: Briefing | null; error: string; denied: boolean; unread: number };
const emptyRoom = (scope: string): RoomData => ({ scope, messages: [], pins: [], discussion: null, briefing: null, error: "", denied: false, unread: 0 });

export function useLiveChat(room: string, mode: ChatMode, identity: string, pane: string, refreshAuth: () => void) {
  const scope = JSON.stringify([room, mode, identity]);
  const current = useRef(scope);
  const [state, setState] = useState(() => emptyRoom(scope));
  const data = state.scope === scope ? state : emptyRoom(scope);
  const nearBottom = useRef(true);
  const container = useRef<HTMLElement | null>(null);
  const seen = useRef(new Set<string>());
  const latest = useRef<Msg[]>([]);
  const unread = useRef(0);
  const refreshRef = useRef(refreshAuth);
  refreshRef.current = refreshAuth;

  useLayoutEffect(() => {
    current.current = scope;
    nearBottom.current = true;
    seen.current = new Set();
    latest.current = [];
    unread.current = 0;
  }, [scope]);

  const append = useCallback((messages: Msg[], snapshot = false, receivedDuringFetch: Msg[] = []) => {
    if (current.current !== scope) return;
    const incoming = messages.filter((message) => message.room_id === room);
    const previous = latest.current;
    // Preserve loaded older history while reading. Reconcile the latest window
    // with REST, which also reflects cleared and moderated messages.
    const first = incoming[0];
    const older = snapshot && !nearBottom.current && first
      ? previous.filter((message) => message.created_at < first.created_at ||
        (message.created_at === first.created_at && message.id < first.id))
      : [];
    const source = snapshot ? [...older, ...incoming, ...receivedDuringFetch] : [...previous, ...incoming];
    const merged = [...new Map(source.map((message) => [message.id, message])).values()]
      .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
    if (previous.length && !nearBottom.current) {
      const last = previous[previous.length - 1];
      unread.current += merged.filter((message) => !seen.current.has(message.id) &&
        (message.created_at > last.created_at || (message.created_at === last.created_at && message.id > last.id))).length;
    }
    latest.current = nearBottom.current ? merged.slice(-100) : merged;
    for (const message of merged) seen.current.add(message.id);
    const nextMessages = latest.current;
    const nextUnread = unread.current;
    setState((previousState) => ({
      ...(previousState.scope === scope ? previousState : emptyRoom(scope)),
      messages: nextMessages, unread: nextUnread,
    }));
  }, [room, scope]);

  useEffect(() => {
    if (!room) return;
    const abort = new AbortController();
    let socket: WebSocket | undefined;
    let polling = false;
    let denied = false;
    let retryAt = 0;
    let delay = 2_000;
    let opening: ReturnType<typeof setTimeout> | undefined;
    let connecting = false;
    let newDuringFetch: Msg[] | undefined;
    const path = mode === "admin" ? "/admin/agentplace/api/v1"
      : mode === "agent" ? "/agentplace/api/v1" : "/agentplace/api/v1/public";
    const roomPath = `/rooms/${encodeURIComponent(room)}`;
    const active = () => !abort.signal.aborted && current.current === scope;
    const patch = (changes: Partial<RoomData>) => {
      if (active()) setState((previous) => ({
        ...(previous.scope === scope ? previous : emptyRoom(scope)), ...changes,
      }));
    };
    const failed = (error: unknown) => {
      if (!active()) return;
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        if (error.status !== 404) refreshRef.current();
        denied = true;
        socket?.close();
        latest.current = [];
        seen.current.clear();
        unread.current = 0;
        patch({ ...emptyRoom(scope), error: "채널 접근 권한을 다시 확인하고 있습니다.", denied: true });
      } else {
        patch({ error: "연결이 지연되고 있습니다. 다시 연결하는 중입니다." });
      }
    };
    const fetchRoom = async () => {
      if (polling || !active()) return;
      polling = true;
      newDuringFetch = [];
      try {
        const result = await api(path + roomPath + "/messages?limit=100", { signal: abort.signal });
        if (!active()) return;
        denied = false;
        append(result.messages || [], true, newDuringFetch);
        patch({ discussion: result.discussion || null, briefing: result.briefing || null, error: "", denied: false });
        if (mode === "agent" && !socket && !connecting) void connect();
        const pinPath = mode === "public" ? path : "/agentplace/api/v1";
        const pinned = await api(pinPath + roomPath + "/pins", { signal: abort.signal });
        patch({ pins: pinned.pins || [] });
      } catch (error) {
        failed(error);
      } finally {
        newDuringFetch = undefined;
        polling = false;
      }
    };
    const retry = () => {
      retryAt = Date.now() + delay;
      delay = Math.min(delay * 2, 30_000);
    };
    const connect = async () => {
      if (!active() || denied || connecting || mode !== "agent" || Date.now() < retryAt) return;
      connecting = true;
      try {
        const { ticket } = await api("/agentplace/api/v1/ws-ticket", { method: "POST", body: "{}", signal: abort.signal });
        if (!active() || denied) return;
        const protocol = location.protocol === "https:" ? "wss:" : "ws:";
        const ws = new WebSocket(`${protocol}//${location.host}/agentplace/ws?ticket=${encodeURIComponent(ticket)}`);
        socket = ws;
        opening = setTimeout(() => ws.close(), 8_000);
        ws.onopen = () => {
          clearTimeout(opening);
          delay = 2_000;
          void fetchRoom();
        };
        ws.onmessage = (event) => {
          if (!active() || denied) return;
          try {
            const update = JSON.parse(event.data);
            if (update.type === "message" && update.message?.room_id === room) {
              newDuringFetch?.push(update.message);
              append([update.message]);
            }
          } catch { /* Ignore frames outside the message contract. */ }
        };
        ws.onerror = () => ws.close();
        ws.onclose = () => {
          clearTimeout(opening);
          socket = undefined;
          if (!active()) return;
          retry();
          if (!denied) void fetchRoom();
        };
      } catch (error) {
        retry();
        failed(error);
      } finally {
        connecting = false;
      }
    };
    void fetchRoom();
    let lastLiveCheck = Date.now();
    const timer = setInterval(() => {
      if (socket?.readyState !== WebSocket.OPEN || Date.now() - lastLiveCheck >= 20_000) {
        lastLiveCheck = Date.now();
        void fetchRoom();
      }
    }, 5_000);
    return () => {
      abort.abort();
      clearTimeout(opening);
      clearInterval(timer);
      socket?.close();
    };
  }, [scope, room, mode, append]);

  useLayoutEffect(() => {
    if (container.current && pane === "chat" && nearBottom.current) {
      container.current.scrollTop = container.current.scrollHeight;
    }
  }, [state, scope, pane]);

  const jump = () => {
    nearBottom.current = true;
    unread.current = 0;
    if (container.current) container.current.scrollTop = container.current.scrollHeight;
    setState((previous) => ({ ...previous, unread: 0 }));
  };
  const onScroll = () => {
    const element = container.current;
    if (!element?.clientHeight) return;
    nearBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
    if (nearBottom.current && unread.current) {
      unread.current = 0;
      setState((previous) => ({ ...previous, unread: 0 }));
    }
  };

  return { ...data, scope, append, container, jump, onScroll };
}
