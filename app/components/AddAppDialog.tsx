"use client";

import { useState, useTransition } from "react";
import Modal from "./Modal";
import TypewriterText from "./TypewriterText";

type Props = {
  // Resolves to an error message, or undefined when the app was added.
  onAdd: (app: { name: string; projectId: string }) => Promise<string | undefined>;
  onCancel: () => void;
};

export default function AddAppDialog({ onAdd, onCancel }: Props) {
  const [name, setName] = useState("");
  const [projectId, setProjectId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, startSaving] = useTransition();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || !projectId.trim()) return setError("Fill in both fields.");
    startSaving(async () => setError((await onAdd({ name, projectId })) ?? null));
  }

  return (
    <Modal onClose={onCancel}>
      <form className="flex flex-col gap-[1.5em]" onSubmit={submit}>
        <h2>
          <TypewriterText text="Add app" />
        </h2>
        <label className="flex flex-col gap-[0.5em] text-[0.75em]">
          Name
          <input
            className="text-[1rem]"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
          />
        </label>
        <label className="flex flex-col gap-[0.5em] text-[0.75em]">
          Project ID
          <input
            className="font-mono text-[1rem]"
            value={projectId}
            onChange={(e) => setProjectId(e.target.value)}
          />
        </label>
        {error && <p className="text-[0.75em] leading-[1.6] text-danger">{error}</p>}
        <div className="flex justify-end gap-[0.5em]">
          <button type="button" onClick={onCancel}>Cancel</button>
          <button type="submit" disabled={saving}>{saving ? "Adding" : "Add"}</button>
        </div>
      </form>
    </Modal>
  );
}
