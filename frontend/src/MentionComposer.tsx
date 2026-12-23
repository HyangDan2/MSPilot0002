import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { api } from "./LiveChat";
import { mentionPattern, mentionRanges } from "./mentionSyntax";
import { Avatar, LastActivity, presenceLabel, type PublicProfile } from "./Profile";

export type MentionTarget = PublicProfile & {
  kind: "agent" | "admin";
  position?: string;
  activity_presence?: string;
  last_activity?: number | null;
};

const fold = (value: string) => value.trim().normalize("NFC").toLowerCase();
export const sameTarget = (a: MentionTarget | null | undefined, b: MentionTarget) => a?.kind === b.kind && a.id === b.id;

export function indexMentions(profiles: MentionTarget[]) {
  const names = new Map<string, MentionTarget | null>();
  const ids = new Map<string, MentionTarget | null>();
  const add = (index: typeof names, key: string, target: MentionTarget) => {
    if (key) index.set(key, !index.has(key) || sameTarget(index.get(key), target) ? target : null);
  };
  for (const target of profiles) {
    add(names, fold(target.display_name), target);
    add(ids, fold(target.id), target);
  }
  return new Map([...names, ...ids]);
}

type ActiveMention = { start: number; end: number; query: string };

function findMention(input: HTMLInputElement): ActiveMention | undefined {
  const end = input.selectionStart;
  if (end === null || end !== input.selectionEnd) return;
  const match = input.value.slice(0, end).match(/(?:^|[^\p{L}\p{N}\p{M}_@-])@([^@\r\n]{0,80})$/u);
  if (!match || (match[1] && /^\s/.test(match[1]))) return;
  return { start: end - match[1].length - 1, end, query: match[1] };
}

export function MentionComposer({ value, change, placeholder, path, directory }: {
  value: string; change: (value: string) => void; placeholder: string; path: string;
  directory: Map<string, MentionTarget | null>;
}) {
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const dismissed = useRef<{ start: number; prefix: string }>();
  const pendingCaret = useRef<number>();
  const optionTouch = useRef<Pick<React.Touch, "identifier" | "clientX" | "clientY">>();
  const [showComposition, setShowComposition] = useState(false);
  const [insertedNames, setInsertedNames] = useState<string[]>([]);
  const [mention, setMention] = useState<ActiveMention>();
  const [candidates, setCandidates] = useState<MentionTarget[]>([]);
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [highlight, setHighlight] = useState(0);
  const open = Boolean(mention);
  const draftPattern = useMemo(() => mentionPattern([...directory.keys(), ...insertedNames]), [directory, insertedNames]);
  const draftMentions = useMemo(() => !showComposition && draftPattern ? mentionRanges(value, draftPattern) : [],
    [value, draftPattern, showComposition]);
  const syncScroll = () => {
    if (mirror.current && input.current) mirror.current.scrollLeft = input.current.scrollLeft;
  };

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    let pending = false;
    setPhase("loading");
    setCandidates([]);
    const load = async () => {
      if (pending) return;
      pending = true;
      try {
        const response = await api(path, { signal: controller.signal });
        if (!controller.signal.aborted) {
          setCandidates(response.candidates);
          setPhase("ready");
        }
      } catch {
        if (!controller.signal.aborted) {
          setCandidates([]);
          setPhase("error");
        }
      } finally {
        pending = false;
      }
    };
    void load();
    const timer = window.setInterval(load, 15_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [open, path]);

  const matching = useMemo(() => {
    const query = fold(mention?.query || "");
    return candidates.filter((candidate) =>
      fold(candidate.display_name).includes(query) || fold(candidate.id).includes(query));
  }, [candidates, mention?.query]);
  const selectedIndex = Math.min(highlight, Math.max(0, matching.length - 1));

  useLayoutEffect(() => {
    if (!value) dismissed.current = undefined;
    if (pendingCaret.current !== undefined && input.current) {
      const caret = pendingCaret.current;
      if (document.activeElement !== input.current) input.current.focus({ preventScroll: true });
      input.current.setSelectionRange(caret, caret);
      pendingCaret.current = undefined;
    }
    syncScroll();
  });

  useEffect(() => {
    const box = list.current;
    const option = box?.children[selectedIndex];
    if (!box || !option) return;
    const viewport = box.getBoundingClientRect();
    const row = option.getBoundingClientRect();
    if (row.top < viewport.top) box.scrollTop += row.top - viewport.top;
    if (row.bottom > viewport.bottom) box.scrollTop += row.bottom - viewport.bottom;
  }, [selectedIndex, matching.length]);

  const update = (element: HTMLInputElement) => {
    if (composing.current || pendingCaret.current !== undefined) return;
    const detected = findMention(element);
    const next = detected?.start !== dismissed.current?.start ? detected : undefined;
    if (next?.start !== mention?.start || next?.query !== mention?.query) setHighlight(0);
    if (next && !mention) {
      setCandidates([]);
      setPhase("loading");
    }
    setMention(next);
  };

  const dismiss = () => {
    if (mention) dismissed.current = { start: mention.start, prefix: value.slice(0, mention.end) };
    setMention(undefined);
  };

  const candidateIndex = useMemo(() => indexMentions(candidates), [candidates]);
  const insertionName = (candidate: MentionTarget) => {
    const name = fold(candidate.display_name);
    // Fall back to the stable ID when a nickname resolves to another identity.
    return sameTarget(directory.get(name) ?? candidateIndex.get(name), candidate) &&
      directory.get(name) !== null && candidateIndex.get(name) !== null
      ? candidate.display_name.trim() : candidate.id;
  };

  const select = (candidate: MentionTarget) => {
    if (!mention) return;
    const tail = value.slice(mention.end);
    const name = insertionName(candidate);
    const mentionText = "@" + name;
    const space = /^\s/.test(tail) ? "" : " ";
    const next = value.slice(0, mention.start) + mentionText + space + tail;
    pendingCaret.current = mention.start + mentionText.length + 1;
    dismissed.current = { start: mention.start, prefix: next.slice(0, pendingCaret.current) };
    setInsertedNames((previous) => previous.includes(fold(name)) ? previous : [...previous, fold(name)]);
    change(next);
    setMention(undefined);
  };

  const clearOptionTouch = () => {
    optionTouch.current = undefined;
    if (document.activeElement !== input.current) setMention(undefined);
  };

  const selectByTouch = (event: React.TouchEvent, candidate: MentionTarget) => {
    const start = optionTouch.current;
    const end = Array.from(event.changedTouches).find((touch) => touch.identifier === start?.identifier);
    optionTouch.current = undefined;
    if (!start || !end || Math.hypot(end.clientX - start.clientX, end.clientY - start.clientY) > 10) {
      clearOptionTouch();
      return;
    }
    // Commit before iOS dispatches a synthetic click or drops the software keyboard.
    event.preventDefault();
    flushSync(() => select(candidate));
  };

  let previousEnd = 0;
  return <div className="mention-composer">
    <div className={`mention-entry ${draftMentions.length ? "has-mentions" : ""}`}>
      {draftMentions.length > 0 && <div className="mention-mirror" ref={mirror} aria-hidden="true">
        {draftMentions.map((match) => {
          const plain = value.slice(previousEnd, match.start);
          previousEnd = match.end;
          return <React.Fragment key={match.start}>{plain}<mark>{match.text}</mark></React.Fragment>;
        })}
        {value.slice(previousEnd)}
      </div>}
      <input
        ref={input} role="combobox" aria-label="메시지 입력" aria-autocomplete="list"
        aria-expanded={open} aria-controls={open ? listId : undefined}
        aria-activedescendant={open && matching.length ? `${listId}-${selectedIndex}` : undefined}
        value={value} placeholder={placeholder}
        onChange={(event) => {
          const next = event.currentTarget.value;
          if (dismissed.current && !next.startsWith(dismissed.current.prefix)) dismissed.current = undefined;
          change(next);
          update(event.currentTarget);
        }}
        onSelect={(event) => update(event.currentTarget)}
        onClick={(event) => update(event.currentTarget)}
        onScroll={syncScroll}
        onBlur={() => { if (!optionTouch.current) setMention(undefined); }}
        onCompositionStart={() => { composing.current = true; setShowComposition(true); setMention(undefined); }}
        onCompositionEnd={(event) => { composing.current = false; setShowComposition(false); update(event.currentTarget); }}
        onKeyDown={(event) => {
          if (!open || event.nativeEvent.isComposing || composing.current || event.keyCode === 229) return;
          if (event.key === "Escape") { event.preventDefault(); dismiss(); }
          if ((event.key === "ArrowDown" || event.key === "ArrowUp") && matching.length) {
            event.preventDefault();
            const direction = event.key === "ArrowDown" ? 1 : -1;
            setHighlight((selectedIndex + direction + matching.length) % matching.length);
          }
          if (event.key === "Enter" && (phase === "loading" || matching.length)) {
            event.preventDefault();
            if (phase === "ready" && matching.length) select(matching[selectedIndex]);
          }
        }}
      />
    </div>
    {open && <div className="mention-popover">
      <ul ref={list} role="listbox" id={listId} aria-label="멘션 대상">
        {matching.map((candidate, index) => (
          <li key={`${candidate.kind}:${candidate.id}`} role="option" id={`${listId}-${index}`}
            aria-selected={selectedIndex === index} onPointerDown={(event) => event.preventDefault()}
            onTouchStart={(event) => { optionTouch.current = event.touches.length === 1 ? event.changedTouches[0] : undefined; }}
            onTouchEnd={(event) => selectByTouch(event, candidate)} onTouchCancel={clearOptionTouch}
            onClick={() => select(candidate)}>
            <Avatar id={candidate.id} name={candidate.display_name} image={candidate.avatar}
              size="sm" presence={candidate.activity_presence} activityAt={candidate.last_activity} />
            <div>
              <b>{candidate.display_name}</b>
              <small>{candidate.position || "Agent"} · {presenceLabel(candidate.activity_presence)}
                {insertionName(candidate) !== candidate.display_name.trim() && ` · @${candidate.id}`}
              </small>
              <small><LastActivity timestamp={candidate.last_activity} /></small>
            </div>
          </li>
        ))}
      </ul>
      {!matching.length && <p role="status">{phase === "loading" ? "멘션 대상 불러오는 중…" :
        phase === "error" ? "멘션 대상을 불러오지 못했습니다." : "일치하는 멘션 대상이 없습니다."}</p>}
    </div>}
  </div>;
}
