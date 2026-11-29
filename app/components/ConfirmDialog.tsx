"use client";

import Modal from "./Modal";
import TypewriterText from "./TypewriterText";

type Props = {
  message: string;
  confirmLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
};

export default function ConfirmDialog({ message, confirmLabel = "OK", onConfirm, onCancel }: Props) {
  return (
    <Modal onClose={onCancel}>
      <div className="flex flex-col gap-[2em]">
        <p className="leading-[1.6]">
          <TypewriterText text={message} />
        </p>
        <div className="flex justify-end gap-[0.5em]">
          <button onClick={onCancel} autoFocus>Cancel</button>
          <button onClick={onConfirm}>{confirmLabel}</button>
        </div>
      </div>
    </Modal>
  );
}
