import "~/index.css";

import { MessageId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { STEER_CHIP_MESSAGES, SteerChips, steerChipTurnInput } from "./SteerChips";

it.each([
  { running: false, canSteer: true },
  { running: true, canSteer: false },
])("shows no chips when running is $running and canSteer is $canSteer", async (state) => {
  await using screen = await render(
    <SteerChips {...state} onSteer={vi.fn()} onOpenSteerPanel={vi.fn()} />,
  );

  expect(screen.container.textContent).toBe("");
});

it("sends the chosen steer from the Steer menu and leaves the draft as it is", async () => {
  const onSteer = vi.fn((_text: string) => Promise.resolve());
  await using screen = await render(
    <>
      <textarea aria-label="Draft" defaultValue="my half-written draft" />
      <SteerChips running canSteer onSteer={onSteer} />
    </>,
  );

  await screen.getByRole("button", { name: "Steer", exact: true }).click();
  await page.getByRole("menuitem", { name: "Stop at the plan" }).click();

  expect(onSteer).toHaveBeenCalledExactlyOnceWith(STEER_CHIP_MESSAGES.plan);
  expect((screen.getByLabelText("Draft").element() as HTMLTextAreaElement).value).toBe(
    "my half-written draft",
  );
});

it("opens the steer panel from Steer…, without sending, only when one is offered", async () => {
  const onSteer = vi.fn((_text: string) => Promise.resolve());
  const onOpenSteerPanel = vi.fn();
  await using screen = await render(
    <SteerChips running canSteer onSteer={onSteer} onOpenSteerPanel={onOpenSteerPanel} />,
  );
  const steerButton = screen.getByRole("button", { name: "Steer", exact: true });

  await steerButton.click();
  await page.getByRole("menuitem", { name: "Steer…" }).click();

  expect(onOpenSteerPanel).toHaveBeenCalledOnce();
  expect(onSteer).not.toHaveBeenCalled();
  await screen.rerender(<SteerChips running canSteer onSteer={onSteer} />);
  await steerButton.click();
  await expect.element(page.getByRole("menuitem", { name: "Shorter" })).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "Steer…" })).not.toBeInTheDocument();
});

it("steers the running turn instead of queueing", () => {
  const input = steerChipTurnInput({
    threadId: ThreadId.make("thread-1"),
    messageId: MessageId.make("message-1"),
    runtimeMode: "full-access",
    text: STEER_CHIP_MESSAGES.shorter,
  });

  expect(input.dispatchMode).toBe("steer");
  expect(input.message).toEqual({
    messageId: "message-1",
    role: "user",
    text: "Steer: keep the rest of this answer shorter.",
    attachments: [],
  });
});
