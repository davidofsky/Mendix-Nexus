"use client";

import { useEffect } from "react";

// Shared pop-up shell: darkened backdrop, styled box, closes on Escape or backdrop click.
export default function Modal({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-(--backdrop) p-[1em]" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        className="dot-pattern w-full max-w-[30em] border-4 border-accent p-[2em]"
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}
