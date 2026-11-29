"use client";

import { useLayoutEffect } from "react";

// Switches between light and dark mode and remembers the choice in localStorage.
// Without a saved choice the theme follows the OS (see globals.css and the script in layout.tsx).
export default function ThemeToggle() {
  // React's dev-mode remount clears the attribute the inline script set; re-apply it. No-op in production.
  useLayoutEffect(() => {
    const theme = localStorage.getItem("theme");
    if (theme) document.documentElement.setAttribute("data-theme", theme);
  }, []);

  function toggle() {
    const current =
      document.documentElement.getAttribute("data-theme") ??
      (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    const next = current === "dark" ? "light" : "dark";
    localStorage.setItem("theme", next);
    document.documentElement.setAttribute("data-theme", next);
  }

  return (
    <button className="fixed right-[1em] bottom-[1em] z-40 px-[0.75em]" title="Toggle dark mode" onClick={toggle}>
      {/* Both icons render; globals.css shows the right one, so server and client HTML match. */}
      <span className="theme-icon-moon" aria-hidden="true">☾</span>
      <span className="theme-icon-sun" aria-hidden="true">☀</span>
    </button>
  );
}
