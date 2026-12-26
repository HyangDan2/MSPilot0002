import React from "react";

// The shared HD2Lab controller (/theme-toggle.js, Server-HQ shared/) owns the choice
// and stores it for every service, so this button only asks it to switch.
declare global {
  interface Window { hd2labTheme?: { toggle: () => void } }
}

export function ThemeToggle() {
  return (
    <button type="button" className="pill-btn icon-btn theme-toggle" aria-label="밝은 화면 / 어두운 화면" title="밝은 화면 / 어두운 화면"
      onClick={() => window.hd2labTheme?.toggle()}>
      <svg className="icon-sun" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
        <circle cx="12" cy="12" r="4.2" />
        <path d="M12 2.5v2.2M12 19.3v2.2M4.93 4.93l1.56 1.56M17.51 17.51l1.56 1.56M2.5 12h2.2M19.3 12h2.2M4.93 19.07l1.56-1.56M17.51 6.49l1.56-1.56" />
      </svg>
      <svg className="icon-moon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
        <path d="M20.4 14.5A8.5 8.5 0 0 1 9.5 3.6a8.5 8.5 0 1 0 10.9 10.9Z" />
      </svg>
    </button>
  );
}
