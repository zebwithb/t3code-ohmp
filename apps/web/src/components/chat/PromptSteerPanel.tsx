import { useGT } from "gt-react";
import { JoystickIcon, XIcon } from "lucide-react";
import { type CSSProperties, type SyntheticEvent, useEffect, useRef, useState } from "react";

import type { PromptSteer } from "~/vendor/prompt-steer/prompt-steer.js";
import { useStableCallback } from "../../hooks/useStableCallback";
import { registerCommands } from "../../shortcuts/dispatcher";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";

const stopReactPropagation = (event: SyntheticEvent) => event.stopPropagation();

/** The tool takes the app's colors and font, so it follows the light and dark themes. */
const HOST_THEME = {
  "--ps-host-bg": "var(--background)",
  "--ps-host-fg": "var(--foreground)",
  "--ps-host-muted": "var(--muted-foreground)",
  "--ps-host-accent": "var(--primary)",
  "--ps-host-font": "var(--font-mono)",
  "--ps-host-font-size": "var(--text-xs)",
} as CSSProperties;

/**
 * The tool's keys, edits and drops stay in the panel, so they cannot reach the panel's own
 * handlers or the thread around it. Pointer events pass, so the panel takes focus as usual.
 */
const ISOLATED_EVENTS = {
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

/** An open Prompt Steer, and where its prompt goes. */
export interface PromptSteerSession {
  /** New on every open, so the tool mounts again with the new draft. */
  readonly key: number;
  readonly initialDraft: string;
  /** Opened from the "Steer…" chip: while the turn runs, the action sends into it. */
  readonly steerTurn: boolean;
  /** Puts the prompt in the composer draft. */
  readonly writeDraft: (text: string) => void;
}

export type PromptSteerRequest = Omit<PromptSteerSession, "key">;

/** Opens Prompt Steer in the right panel, starting from the composer draft. */
export function PromptSteerButton({ onOpen }: { readonly onOpen: () => void }) {
  const gt = useGT();
  const label = gt("Steer prompt");
  return (
    <SharedTooltipTrigger
      render={
        <Button type="button" variant="ghost" size="icon-sm" aria-label={label} onClick={onOpen} />
      }
      label={label}
    >
      <JoystickIcon />
    </SharedTooltipTrigger>
  );
}

/**
 * Prompt Steer in the right panel, beside the thread. From the composer button, "Use prompt"
 * replaces the draft. From the "Steer…" chip, "Steer turn" sends the prompt into the running turn
 * and leaves the draft alone; once the turn ends, the action becomes "Use prompt" and adds the
 * prompt to the draft, so nothing written is lost. Close or Esc leaves the draft as it was.
 */
export function PromptSteerPanel({
  session,
  canSteerTurn,
  onSteerTurn,
  onClose,
}: {
  readonly session: PromptSteerSession | null;
  /** A turn is running and takes steers. */
  readonly canSteerTurn: boolean;
  readonly onSteerTurn: (text: string) => Promise<void>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  if (session === null) {
    return (
      <p className="p-4 text-muted-foreground text-sm">
        {gt("Open Prompt Steer from the composer.")}
      </p>
    );
  }
  return (
    <PromptSteerSurface
      key={session.key}
      session={session}
      steering={session.steerTurn && canSteerTurn}
      onSteerTurn={onSteerTurn}
      onClose={onClose}
    />
  );
}

/**
 * Mounts the vendored tool into a node React never renders into. The tool positions its knobs in
 * its own root, so they stay on the text as the panel scrolls; the header with Close stays above.
 */
function PromptSteerSurface({
  session,
  steering,
  onSteerTurn,
  onClose,
}: {
  readonly session: PromptSteerSession;
  readonly steering: boolean;
  readonly onSteerTurn: (text: string) => Promise<void>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const panelRef = useRef<HTMLElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const steerRef = useRef<PromptSteer | null>(null);
  const sendingRef = useRef(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const actionLabel = steering ? gt("Steer turn") : gt("Use prompt");
  const labelRef = useRef(actionLabel);
  const onCloseStable = useStableCallback(onClose);
  const onPrompt = useStableCallback((text: string) => {
    if (sendingRef.current) return;
    if (!steering) {
      session.writeDraft(text);
      onClose();
      return;
    }
    sendingRef.current = true;
    onSteerTurn(text).then(onClose, (error: unknown) => {
      // The turn can end as the steer goes out: the text goes to the draft instead.
      session.writeDraft(text);
      toastManager.add({
        type: "error",
        title: gt("Could not steer the turn. The text is in the draft."),
        ...(error instanceof Error ? { description: error.message } : {}),
      });
      onClose();
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the vendored tool into a DOM node React does not own, and destroys it on close
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let closed = false;
    // The tool reads localStorage and document when imported, so it loads only on open.
    Promise.all([
      import("~/vendor/prompt-steer/prompt-steer.js"),
      import("~/vendor/prompt-steer/prompt-steer.css"),
    ]).then(
      ([{ mountPromptSteer }]) => {
        if (closed) return;
        steerRef.current = mountPromptSteer(root, {
          initialDraft: session.initialDraft,
          sound: false,
          actionLabel: labelRef.current,
          copy: false,
          theme: "host",
          onPrompt,
        });
        root.querySelector<HTMLInputElement>(".ps-draft-input")?.focus();
      },
      () => {
        if (!closed) setLoadFailed(true);
      },
    );
    return () => {
      closed = true;
      steerRef.current?.destroy();
      steerRef.current = null;
    };
  }, [session.initialDraft, onPrompt]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- renames the tool's action in place when the turn ends, keeping the prompt written so far
  useEffect(() => {
    labelRef.current = actionLabel;
    steerRef.current?.setActionLabel(actionLabel);
  }, [actionLabel]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the panel's key scopes while it is open
  useEffect(() => {
    const isInPanel = (event: KeyboardEvent) =>
      event.target instanceof Node && panelRef.current?.contains(event.target) === true;
    // Esc closes, unless the tool's own endpoint dialog is open and takes it. Keys from inside the
    // panel stop here, so no app shortcut runs from the tool; keys elsewhere work as usual.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !panelRef.current?.querySelector("dialog[open]")) {
        event.preventDefault();
        onCloseStable();
      }
      return true;
    };
    const disposeCapture = registerCommands({}, { capture: true, when: isInPanel, onKeyDown });
    const disposeBubble = registerCommands({}, { when: isInPanel, onKeyDown });
    return () => {
      disposeCapture();
      disposeBubble();
    };
  }, [onCloseStable]);

  const title = !session.steerTurn
    ? gt("Steer prompt")
    : steering
      ? gt("Steer the running turn")
      : gt("The turn ended. Use prompt puts the text in the draft.");
  return (
    <section
      ref={panelRef}
      aria-label={gt("Prompt Steer")}
      data-prompt-steer-panel="true"
      className="flex h-full min-h-0 flex-col bg-background text-foreground"
      {...ISOLATED_EVENTS}
    >
      <header className="flex h-9 shrink-0 items-center gap-2 border-border/60 border-b ps-3 pe-1.5 text-muted-foreground text-xs">
        <JoystickIcon className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate" data-prompt-steer-title="true">
          {title}
        </span>
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={gt("Close")}
              onClick={onCloseStable}
            />
          }
          label={gt("Close")}
        >
          <XIcon />
        </SharedTooltipTrigger>
      </header>
      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain">
        <div ref={rootRef} style={HOST_THEME} />
      </div>
      {loadFailed ? (
        <p role="alert" className="p-4 text-center text-sm">
          {gt("Prompt Steer did not load.")}
        </p>
      ) : null}
    </section>
  );
}
