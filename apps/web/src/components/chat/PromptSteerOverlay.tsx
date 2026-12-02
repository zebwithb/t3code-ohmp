import { useGT } from "gt-react";
import { JoystickIcon, XIcon } from "lucide-react";
import { type SyntheticEvent, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useStableCallback } from "../../hooks/useStableCallback";
import { registerCommands } from "../../shortcuts/dispatcher";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const stopReactPropagation = (event: SyntheticEvent) => event.stopPropagation();

/**
 * React events bubble through a portal to the composer form around the button. The tool's
 * clicks, keys and form submits stay inside the overlay, so they cannot focus or send the
 * composer behind it.
 */
const ISOLATED_EVENTS = {
  onClick: stopReactPropagation,
  onDoubleClick: stopReactPropagation,
  onPointerDown: stopReactPropagation,
  onPointerUp: stopReactPropagation,
  onMouseDown: stopReactPropagation,
  onMouseUp: stopReactPropagation,
  onContextMenu: stopReactPropagation,
  onKeyDown: stopReactPropagation,
  onKeyUp: stopReactPropagation,
  onSubmit: stopReactPropagation,
  onInput: stopReactPropagation,
  onChange: stopReactPropagation,
  onPaste: stopReactPropagation,
  onCopy: stopReactPropagation,
  onCut: stopReactPropagation,
  onDragEnter: stopReactPropagation,
  onDragOver: stopReactPropagation,
  onDragLeave: stopReactPropagation,
  onDrop: stopReactPropagation,
};

/**
 * Opens Prompt Steer over the whole window, starting from the composer draft. "Use prompt"
 * puts the steered prompt in the draft and closes it; Close or Esc leaves the draft as it was.
 */
export function PromptSteerButton({
  readDraft,
  onPrompt,
}: {
  /** The composer draft at the moment the button is pressed. */
  readonly readDraft: () => string;
  /** Replaces the composer draft. */
  readonly onPrompt: (text: string) => void;
}) {
  const gt = useGT();
  const [openDraft, setOpenDraft] = useState<string | null>(null);
  const label = gt("Steer prompt");
  return (
    <>
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            onClick={() => setOpenDraft(readDraft())}
          />
        }
        label={label}
      >
        <JoystickIcon />
      </SharedTooltipTrigger>
      {openDraft === null ? null : (
        <PromptSteerOverlay
          initialDraft={openDraft}
          onPrompt={(text) => {
            onPrompt(text);
            setOpenDraft(null);
          }}
          onClose={() => setOpenDraft(null)}
        />
      )}
    </>
  );
}

/**
 * Full-window layer on `document.body` that scrolls vertically, so a tall prompt stays reachable.
 * The tool positions its knobs in its own root, so they stay on the text as the layer scrolls; the
 * Close button is fixed and stays in view. React never renders inside the tool's root.
 */
function PromptSteerOverlay({
  initialDraft,
  onPrompt,
  onClose,
}: {
  readonly initialDraft: string;
  readonly onPrompt: (text: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const rootRef = useRef<HTMLDivElement>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const onPromptStable = useStableCallback(onPrompt);
  const onCloseStable = useStableCallback(onClose);
  const actionLabel = gt("Use prompt");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the vendored tool into a DOM node React does not own, and destroys it on close
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let steer: { destroy(): void } | undefined;
    let closed = false;
    // The tool reads localStorage and document when imported, so it loads only on open.
    Promise.all([
      import("~/vendor/prompt-steer/prompt-steer.js"),
      import("~/vendor/prompt-steer/prompt-steer.css"),
    ]).then(
      ([{ mountPromptSteer }]) => {
        if (closed) return;
        steer = mountPromptSteer(root, {
          initialDraft,
          sound: false,
          actionLabel,
          copy: false,
          onPrompt: onPromptStable,
        });
        root.querySelector<HTMLInputElement>(".ps-draft-input")?.focus();
      },
      () => {
        if (!closed) setLoadFailed(true);
      },
    );
    return () => {
      closed = true;
      steer?.destroy();
    };
  }, [initialDraft, actionLabel, onPromptStable]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the overlay's key scopes while it is open
  useEffect(() => {
    // Esc closes, unless the tool's own endpoint dialog is open and takes it. Every key stops here,
    // so no app shortcut runs behind the overlay.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !rootRef.current?.querySelector("dialog[open]")) {
        event.preventDefault();
        onCloseStable();
      }
      return true;
    };
    const disposeCapture = registerCommands({}, { capture: true, onKeyDown });
    const disposeBubble = registerCommands({}, { onKeyDown });
    return () => {
      disposeCapture();
      disposeBubble();
    };
  }, [onCloseStable]);

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={gt("Steer prompt")}
      data-prompt-steer-overlay="true"
      className="fixed inset-0 z-90 overflow-x-hidden overflow-y-auto overscroll-contain bg-black text-white"
      {...ISOLATED_EVENTS}
    >
      <div ref={rootRef} />
      {loadFailed ? (
        <p role="alert" className="absolute inset-x-0 top-1/2 text-center text-sm">
          {gt("Prompt Steer did not load.")}
        </p>
      ) : null}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="fixed top-2 left-2"
        onClick={onCloseStable}
      >
        <XIcon />
        {gt("Close")}
      </Button>
    </div>,
    document.body,
  );
}
