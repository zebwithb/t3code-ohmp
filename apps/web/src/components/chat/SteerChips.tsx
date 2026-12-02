import type { MessageId, RuntimeMode, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { NavigationIcon } from "lucide-react";
import { useState } from "react";

import { DEFAULT_INTERACTION_MODE } from "../../types";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { useComposerMenuProps } from "./composerEventScope";

/** The text each chip sends into the running turn. */
export const STEER_CHIP_MESSAGES = {
  shorter: "Steer: keep the rest of this answer shorter.",
  simpler: "Steer: use simpler words and fewer details from here.",
  example: "Steer: show one concrete example next.",
  deeper: "Steer: go deeper on the current point.",
  plan: "Steer: stop after the plan. Do not edit files yet.",
} as const;

type SteerChipId = keyof typeof STEER_CHIP_MESSAGES;

/** A chip's turn: a plain user message steered into the running turn, apart from the draft. */
export function steerChipTurnInput(input: {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly runtimeMode: RuntimeMode;
  readonly text: string;
}) {
  return {
    threadId: input.threadId,
    message: {
      messageId: input.messageId,
      role: "user" as const,
      text: input.text,
      attachments: [],
    },
    runtimeMode: input.runtimeMode,
    interactionMode: DEFAULT_INTERACTION_MODE,
    dispatchMode: "steer" as const,
  };
}

/**
 * One-click steer messages for the running turn, behind one quiet "Steer" button in the composer
 * footer. Each item sends its own text, so the draft in the composer stays as it is. "Steer…"
 * opens Prompt Steer to write a steer of one's own.
 */
export function SteerChips({
  running,
  canSteer,
  onSteer,
  onOpenSteerPanel,
}: {
  running: boolean;
  canSteer: boolean;
  onSteer: ((text: string) => Promise<void>) | undefined;
  /** Opens Prompt Steer with an empty draft, its action sending into the running turn. */
  onOpenSteerPanel?: (() => void) | undefined;
}) {
  const gt = useGT();
  const menuProps = useComposerMenuProps();
  const [sendingId, setSendingId] = useState<SteerChipId | null>(null);
  if (!running || !canSteer || !onSteer) return null;

  const labels: Record<SteerChipId, string> = {
    shorter: gt("Shorter"),
    simpler: gt("Simpler"),
    example: gt("Show an example"),
    deeper: gt("Go deeper"),
    plan: gt("Stop at the plan"),
  };
  const send = (id: SteerChipId) => {
    setSendingId(id);
    onSteer(STEER_CHIP_MESSAGES[id])
      .catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: gt("Could not send the steer."),
          ...(error instanceof Error ? { description: error.message } : {}),
        });
      })
      .finally(() => setSendingId(null));
  };

  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            variant="ghost-muted"
            size="xs"
            className="me-2"
            data-steer-chips="true"
          />
        }
      >
        <NavigationIcon />
        {gt("Steer")}
      </MenuTrigger>
      <MenuPopup align="start" side="top" {...menuProps}>
        {(Object.keys(STEER_CHIP_MESSAGES) as SteerChipId[]).map((id) => (
          <MenuItem key={id} disabled={sendingId !== null} onClick={() => send(id)}>
            {labels[id]}
          </MenuItem>
        ))}
        {onOpenSteerPanel ? (
          <>
            <MenuSeparator />
            <MenuItem disabled={sendingId !== null} onClick={onOpenSteerPanel}>
              {gt("Steer…")}
            </MenuItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
