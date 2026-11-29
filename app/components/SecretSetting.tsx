"use client";

import { useRef, useState, useTransition } from "react";

type Props = {
  title: string;
  initiallySet: boolean;
  save: (value: string) => Promise<{ error?: string }>;
  // Offer a Generate button (for secrets this app makes up itself, like the MCP token).
  canGenerate?: boolean;
};

// A secret setting (MCP token, Mendix PAT). A saved value is never shown again; the field is only for
// entering (or generating) a new one.
export default function SecretSetting({ title, initiallySet, save: saveValue, canGenerate }: Props) {
  const [isSet, setIsSet] = useState(initiallySet);
  const [token, setToken] = useState("");
  const [generated, setGenerated] = useState(false); // the field holds a token made by Generate (offer Copy)
  const input = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [saving, startSaving] = useTransition();

  function generate() {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    // base64url: 32 bytes -> 43 chars of A-Z a-z 0-9 - _, safe in headers, shells and .env files.
    setToken(btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
    setGenerated(true);
    setMessage({ text: "New token generated. Copy it now, then save: it is hidden after saving." });
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(token);
    } catch {
      // The Clipboard API only works over HTTPS or on localhost; fall back to copying the selected field.
      input.current?.select();
      if (!document.execCommand("copy")) return setMessage({ text: "Couldn't copy; select the token and copy it yourself.", error: true });
    }
    setMessage({ text: "Copied. Save to use it: it is hidden after saving." });
  }

  function save(e: React.FormEvent) {
    e.preventDefault();
    startSaving(async () => {
      const { error } = await saveValue(token);
      if (error) return setMessage({ text: error, error: true });
      setToken("");
      setGenerated(false);
      setIsSet(true);
      setMessage({ text: "Saved." });
    });
  }

  return (
    <form className="flex flex-col gap-[1em]" onSubmit={save}>
      <h2>{title}</h2>
      <input
        className="w-full font-mono text-[0.85rem]"
        ref={input}
        value={token}
        onChange={(e) => {
          setToken(e.target.value);
          setGenerated(false);
        }}
        placeholder={isSet ? "Saved [hidden]. Enter a new one to replace it" : "Not set"}
        aria-label={title}
        spellCheck={false}
      />
      {message && <p className={`text-[0.75em] leading-[1.6] ${message.error ? "text-danger" : ""}`}>{message.text}</p>}
      <div className="flex justify-end gap-[0.5em]">
        {generated && token && <button type="button" onClick={copy}>Copy</button>}
        {canGenerate && <button type="button" onClick={generate}>Generate</button>}
        <button type="submit" disabled={saving}>{saving ? "Saving" : "Save"}</button>
      </div>
    </form>
  );
}
