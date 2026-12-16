import React, { useEffect, useState } from "react";

const themes = { a: "Midnight", b: "Clean Light", c: "Warm Editorial" };
type Theme = keyof typeof themes;
const themeKey = "agentplace-theme";

function storedTheme(): Theme {
  try {
    const value = localStorage.getItem(themeKey);
    if (value === "a" || value === "b" || value === "c") return value;
  } catch {
    // Embedded storage may be disabled.
  }
  return "c";
}

document.documentElement.dataset.theme = storedTheme();

export function Settings({ close }: { close: () => void }) {
  const [theme, setTheme] = useState(storedTheme);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === themeKey) setTheme(storedTheme());
    };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    window.addEventListener("storage", sync);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener("keydown", escape);
    };
  }, [close]);
  return <div className="modal-backdrop" onClick={close}>
    <div className="modal" role="dialog" aria-modal="true" aria-label="Settings" onClick={(e) => e.stopPropagation()}>
      <div className="modal-head"><h3>Settings</h3><button className="pill-btn" autoFocus onClick={close}>닫기</button></div>
      <div className="field">
        <label>Theme</label>
        <div className="theme-grid">
          {Object.entries(themes).map(([key, label]) => <button key={key}
            aria-pressed={theme === key} className={`theme-opt ${theme === key ? "active" : ""}`}
            onClick={() => {
              setTheme(key as Theme);
              document.documentElement.dataset.theme = key;
              try { localStorage.setItem(themeKey, key); } catch { /* storage disabled */ }
            }}>{label}</button>)}
        </div>
      </div>
    </div>
  </div>;
}

window.addEventListener("storage", (event) => {
  if (event.key === themeKey) document.documentElement.dataset.theme = storedTheme();
});

export function SettingsButton({ open }: { open: () => void }) {
  return <button className="pill-btn icon-btn" onClick={open} aria-label="설정"><span aria-hidden="true">⚙</span></button>;
}
