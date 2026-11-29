"use client";

import { useEffect, useState } from "react";

// Reveals the text one character at a time, followed by a blinking block cursor
// that disappears once the text is fully typed.
export default function TypewriterText({ text, speed = 40 }: { text: string; speed?: number }) {
  const [typed, setTyped] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => {
      setTyped((n) => {
        if (n >= text.length) clearInterval(timer);
        return Math.min(n + 1, text.length);
      });
    }, speed);
    return () => clearInterval(timer);
  }, [text, speed]);

  return (
    <span aria-label={text}>
      <span aria-hidden="true">{text.slice(0, typed)}</span>
      {typed < text.length && <span className="terminal-cursor" aria-hidden="true">█</span>}
    </span>
  );
}
