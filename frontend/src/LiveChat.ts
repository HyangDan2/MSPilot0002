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

const PAGE_SIZE = 20;
const CACHE_LIMIT = 100;
const HISTORY_EDGE = 72;
type Direction = "older" | "newer" | "latest";
type MessageKey = Pick<Msg, "created_at" | "id">;
type MessageWindow = { messages: Msg[]; older: boolean; newer: boolean };
type RoomData = MessageWindow & {
  scope: string; pins: any[]; discussion: any; briefing: Briefing | null; error: string;
  denied: boolean; unread: number; loading: Direction | null; historyError: string;
};

const emptyWindow = (): MessageWindow => ({ messages: [], older: false, newer: false });
const emptyRoom = (scope: string): RoomData => ({
  ...emptyWindow(), scope, pins: [], discussion: null, briefing: null, error: "",
  denied: false, unread: 0, loading: null, historyError: "",
});
const compare = (a: MessageKey, b: MessageKey) =>
  a.created_at - b.created_at || (a.id === b.id ? 0 : a.id < b.id ? -1 : 1);
const cursor = (message: MessageKey) => `${message.created_at}:${message.id}`;
const merge = (messages: Msg[]) => [...new Map(messages.map((message) => [message.id, message])).values()].sort(compare);

export function useLiveChat(room: string, mode: ChatMode, identity: string, pane: string, refreshAuth: () => void) {
  const scope = JSON.stringify([room, mode, identity]);
  const current = useRef(scope);
  const [state, setState] = useState(() => emptyRoom(scope));
  const data = state.scope === scope ? state : emptyRoom(scope);
  const container = useRef<HTMLElement | null>(null);
  const cache = useRef<MessageWindow>(emptyWindow());
  const initialized = useRef(false);
  const follow = useRef(true);
  const list = useRef<HTMLDivElement | null>(null);
  const scrollTop = useRef(0);
  const anchor = useRef<{ id: string; offset: number }>();
  const newest = useRef<MessageKey>();
  const unread = useRef(0);
  const load = useRef<(direction: Direction, automatic?: boolean) => void>();
  const refreshRef = useRef(refreshAuth);
  refreshRef.current = refreshAuth;

  useLayoutEffect(() => {
    current.current = scope;
    cache.current = emptyWindow();
    initialized.current = false;
    follow.current = true;
    scrollTop.current = 0;
    anchor.current = undefined;
    newest.current = undefined;
    unread.current = 0;
    load.current = undefined;
  }, [scope]);

  const publish = useCallback((window: MessageWindow, trim: "older" | "newer", pin = true) => {
    if (current.current !== scope) return;
    const element = container.current;
    if (pin && !follow.current && !anchor.current && element?.clientHeight) {
      const top = element.getBoundingClientRect().top;
      const visible = Array.from(element.querySelectorAll<HTMLElement>("[data-message-id]"))
        .find((message) => message.getBoundingClientRect().bottom > top);
      if (visible?.dataset.messageId) {
        anchor.current = { id: visible.dataset.messageId, offset: visible.getBoundingClientRect().top - top };
      }
    }
    const overflow = window.messages.length > CACHE_LIMIT;
    cache.current = {
      ...window,
      messages: trim === "older" ? window.messages.slice(-CACHE_LIMIT) : window.messages.slice(0, CACHE_LIMIT),
      older: window.older || (overflow && trim === "older"),
      newer: window.newer || (overflow && trim === "newer"),
    };
    const next = cache.current;
    const count = unread.current;
    setState((previous) => ({ ...(previous.scope === scope ? previous : emptyRoom(scope)), ...next, unread: count }));
  }, [scope]);

  const countLive = useCallback((incoming: Msg[]) => {
    const last = newest.current;
    const added = last ? incoming.filter((message) => compare(message, last) > 0) : incoming;
    const latest = added.at(-1);
    if (latest) newest.current = { created_at: latest.created_at, id: latest.id };
    if (!follow.current && last) unread.current += added.length;
  }, []);

  const append = useCallback((messages: Msg[]) => {
    if (current.current !== scope) return;
    const incoming = merge(messages.filter((message) => message.room_id === room));
    countLive(incoming);
    const previous = cache.current;
    if (previous.newer) {
      const count = unread.current;
      setState((state) => state.scope === scope ? { ...state, unread: count } : state);
      return;
    }
    publish({ ...previous, messages: merge([...previous.messages, ...incoming]) }, follow.current ? "older" : "newer");
  }, [room, scope, countLive, publish]);

  useEffect(() => {
    if (!room) return;
    const abort = new AbortController();
    let socket: WebSocket | undefined;
    let polling = false;
    let paging = false;
    let generation = 0;
    let denied = false;
    let retryAt = 0;
    let delay = 2_000;
    let opening: ReturnType<typeof setTimeout> | undefined;
    let connecting = false;
    let newDuringFetch: Msg[] | undefined;
    const path = mode === "admin" ? "/admin/agentplace/api/v1"
      : mode === "agent" ? "/agentplace/api/v1" : "/agentplace/api/v1/public";
    const roomPath = `/rooms/${encodeURIComponent(room)}`;
    const messagesPath = path + roomPath + `/messages?limit=${PAGE_SIZE}`;
    const active = () => !abort.signal.aborted && current.current === scope;
    const patch = (changes: Partial<RoomData>) => {
      if (active()) setState((previous) => ({
        ...(previous.scope === scope ? previous : emptyRoom(scope)), ...changes,
      }));
    };
    const accessError = (error: unknown): error is ApiError =>
      error instanceof ApiError && [401, 403, 404].includes(error.status);
    const failed = (error: unknown) => {
      if (!active()) return;
      if (accessError(error)) {
        if (error.status !== 404) refreshRef.current();
        denied = true;
        generation += 1;
        socket?.close();
        cache.current = emptyWindow();
        initialized.current = false;
        follow.current = true;
        newest.current = undefined;
        anchor.current = undefined;
        unread.current = 0;
        patch({ ...emptyRoom(scope), error: "채널 접근 권한을 다시 확인하고 있습니다.", denied: true });
      } else {
        patch({ error: "연결이 지연되고 있습니다. 다시 연결하는 중입니다." });
      }
    };

    const fetchRoom = async () => {
      if (polling || !active()) return;
      polling = true;
      const started = generation;
      newDuringFetch = [];
      try {
        const result = await api(messagesPath, { signal: abort.signal });
        if (!active() || started !== generation) return;
        denied = false;
        const incoming = merge([...(result.messages as Msg[]), ...newDuringFetch]);
        const previous = cache.current;
        const first = incoming[0];
        const last = previous.messages.at(-1);
        const disjoint = first && last && compare(first, last) > 0;
        countLive(incoming);
        if (!initialized.current || !first || (follow.current && disjoint)) {
          initialized.current = true;
          if (!first) {
            newest.current = undefined;
            unread.current = 0;
            follow.current = true;
          }
          publish({ messages: incoming, older: result.has_more, newer: false }, "older");
        } else if (previous.newer || disjoint) {
          publish({ ...previous, newer: true }, "newer");
        } else {
          const retained = previous.messages.filter((message) => compare(message, first) < 0);
          publish({ messages: merge([...retained, ...incoming]), older: retained.length ? previous.older : result.has_more,
            newer: false }, follow.current ? "older" : "newer");
        }
        patch({ discussion: result.discussion || null, briefing: result.briefing || null, error: "", denied: false });
        if (mode === "agent" && !socket && !connecting) void connect();
        const pinPath = mode === "public" ? path : "/agentplace/api/v1";
        const pinned = await api(pinPath + roomPath + "/pins", { signal: abort.signal });
        if (started === generation) patch({ pins: pinned.pins || [] });
      } catch (error) {
        if (started === generation) failed(error);
      } finally {
        newDuringFetch = undefined;
        polling = false;
      }
    };

    const page = async (direction: Direction, automatic = false) => {
      if (!active() || denied || paging) return;
      const previous = cache.current;
      const older = direction === "older";
      const latest = direction === "latest";
      const boundary = older ? previous.messages[0] : previous.messages.at(-1);
      if (!latest && (!boundary || !(older ? previous.older : previous.newer))) return;
      paging = true;
      const started = latest ? ++generation : generation;
      patch({ loading: direction, historyError: "" });
      try {
        const suffix = latest || !boundary ? "" :
          `&${older ? "before_cursor" : "after_cursor"}=${encodeURIComponent(cursor(boundary))}`;
        const result = await api(messagesPath + suffix, { signal: abort.signal });
        if (!active() || denied || started !== generation) return;
        const incoming: Msg[] = result.messages;
        const present = cache.current;
        if (latest) {
          follow.current = true;
          anchor.current = undefined;
          unread.current = 0;
          countLive(incoming);
          const last = incoming.at(-1);
          // Retain live messages already received beyond the latest REST page.
          const live = !present.newer && last ? present.messages.filter((message) => compare(message, last) > 0) : [];
          publish({ messages: merge([...incoming, ...live]), older: result.has_more, newer: false }, "older", false);
        } else {
          const edge = older ? present.messages[0] : present.messages.at(-1);
          const element = container.current;
          const moved = automatic && element && (older ? element.scrollTop :
            element.scrollHeight - element.scrollTop - element.clientHeight) > HISTORY_EDGE * 2;
          if (!edge || edge.id !== boundary?.id || moved) return;
          const messages = merge([...present.messages, ...incoming]);
          const last = messages.at(-1);
          follow.current = false;
          publish({ messages, older: older ? result.has_more : present.older,
            newer: older ? present.newer : result.has_more || Boolean(last && newest.current && compare(last, newest.current) < 0),
          }, older ? "newer" : "older");
        }
      } catch (error) {
        if (!active() || started !== generation) return;
        if (accessError(error)) failed(error);
        else patch({ historyError: "메시지를 불러오지 못했습니다. 다시 시도해 주세요." });
      } finally {
        paging = false;
        if (started === generation) patch({ loading: null });
      }
    };
    load.current = (direction, automatic) => void page(direction, automatic);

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
              if (newDuringFetch) {
                newDuringFetch.push(update.message);
                if (newDuringFetch.length > PAGE_SIZE) newDuringFetch.shift();
              }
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
      load.current = undefined;
      clearTimeout(opening);
      clearInterval(timer);
      socket?.close();
    };
  }, [scope, room, mode, append, countLive, publish]);


  useLayoutEffect(() => {
    const element = container.current;
    if (!element?.clientHeight || pane !== "chat") return;
    if (follow.current && !data.newer) {
      element.scrollTop = element.scrollHeight;
    } else if (anchor.current) {
      const { id, offset } = anchor.current;
      const match = Array.from(element.querySelectorAll<HTMLElement>("[data-message-id]"))
        .find((message) => message.dataset.messageId === id);
      if (match) element.scrollTop += match.getBoundingClientRect().top - element.getBoundingClientRect().top - offset;
    }
    anchor.current = undefined;
    scrollTop.current = element.scrollTop;
  }, [data.messages, data.newer, scope, pane]);

  useLayoutEffect(() => {
    const element = container.current;
    const content = list.current;
    if (!element || !content || pane !== "chat") return;
    const observer = new ResizeObserver(() => {
      if (follow.current && !cache.current.newer && element.clientHeight) {
        element.scrollTop = element.scrollHeight;
        scrollTop.current = element.scrollTop;
      }
    });
    observer.observe(element);
    observer.observe(content);
    return () => observer.disconnect();
  }, [pane]);

  const jump = () => {
    if (cache.current.newer) {
      load.current?.("latest");
      return;
    }
    follow.current = true;
    unread.current = 0;
    if (container.current) container.current.scrollTop = container.current.scrollHeight;
    setState((previous) => ({ ...previous, unread: 0 }));
  };
  const onScroll = () => {
    const element = container.current;
    if (!element?.clientHeight) return;
    const top = element.scrollTop;
    const distance = element.scrollHeight - top - element.clientHeight;
    const previous = scrollTop.current;
    scrollTop.current = top;
    if (Math.abs(top - previous) < 1) return;
    follow.current = !cache.current.newer && distance < 48;
    if (follow.current && unread.current) {
      unread.current = 0;
      setState((state) => ({ ...state, unread: 0 }));
    }
    if (top < previous && top <= HISTORY_EDGE) load.current?.("older", true);
    if (top > previous && distance <= HISTORY_EDGE) load.current?.("newer", true);
  };

  return { ...data, scope, append, container, list, jump, onScroll,
    loadOlder: () => load.current?.("older"), loadNewer: () => load.current?.("newer") };
}
