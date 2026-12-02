import "~/index.css";

import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  dispatchedCommands,
  emitThreadEvent,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";

// The socket is the only fake layer.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

it("opens beside the thread: Use prompt replaces the draft, Esc keeps it, a tall prompt scrolls in the panel", async () => {
  await page.viewport(1400, 800);
  const thread = threadWithHistory("thread-prompt-steer", 1);
  using _environment = installFakeEnvironment([thread]);
  const draft = await renderThread(thread);
  const panel = page.getByRole("region", { name: "Prompt Steer" });
  const useButton = page.getByRole("button", { name: "Use prompt" });

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("fix the login timeout");
  await vi.waitFor(() => expect(draft()).toBe("fix the login timeout"));

  // The button opens the tool in the right panel, with the draft, and the thread stays in view.
  await page.getByRole("button", { name: "Steer prompt" }).click();
  await expect.element(useButton).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Prompt Steer" })).toBeVisible();
  const answer = page.getByText(`Answer 0 for ${thread.id}.`);
  await expect.element(answer).toBeVisible();
  expect(panel.element().contains(answer.element())).toBe(false);
  expect(answer.element().getBoundingClientRect().right).toBeLessThanOrEqual(
    panel.element().getBoundingClientRect().left,
  );
  const draftInput = document.querySelector(".ps-draft-input") as HTMLInputElement;
  expect(draftInput.value).toBe("fix the login timeout");
  // Narrow, the prompt to send sits below the text.
  const side = document.querySelector(".ps-side")!.getBoundingClientRect();
  expect(side.top).toBeGreaterThanOrEqual(
    document.querySelector(".ps-stage")!.getBoundingClientRect().bottom - 1,
  );
  const compiled = document.querySelector(".ps-compiled-text")?.textContent ?? "";
  expect(compiled).toContain("fix the login timeout");
  expect(compiled).not.toBe("fix the login timeout");

  // Keys typed in the tool stay in it: the composer draft does not change.
  await userEvent.type(draftInput, " now");
  expect(draftInput.value).toBe("fix the login timeout now");
  expect(draft()).toBe("fix the login timeout");
  const steered = document.querySelector(".ps-compiled-text")?.textContent ?? "";

  // Use prompt puts the compiled text in the draft and closes the panel.
  await useButton.click();
  await expect.element(panel).not.toBeInTheDocument();
  await vi.waitFor(() => expect(draft()).toBe(steered));
  expect(document.querySelector(".prompt-steer")).toBeNull();

  // Esc closes it again and leaves the draft as it was.
  await page.getByRole("button", { name: "Steer prompt" }).click();
  await expect.element(useButton).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(panel).not.toBeInTheDocument();
  expect(draft()).toBe(steered);
  expect(document.documentElement.hasAttribute("data-cursor")).toBe(false);

  // A grown prompt is taller than the panel, which scrolls. Close stays in view, and the knob and
  // the rail stay on the text when the tool lays out again while scrolled.
  await page.getByRole("button", { name: "Steer prompt" }).click();
  await expect.element(useButton).toBeVisible();
  const knob = page.getByRole("button", { name: /drag to grow the prompt/ });
  // The simulated source writes the text past the knob first; dragging down the column shows it.
  await vi.waitFor(
    () => {
      expect(parseFloat(knob.element().style.getPropertyValue("--buffer"))).toBeGreaterThan(0);
      expect(knob.element().hasAttribute("data-generating")).toBe(false);
    },
    { timeout: 5000 },
  );
  // Dropped on the middle of a line far down the column, the knob sits on that line.
  const column = (document.querySelector(".ps-text") as HTMLElement).getBoundingClientRect();
  const panelBox = panel.element().getBoundingClientRect();
  const firstLine =
    column.top + parseFloat(getComputedStyle(document.querySelector(".ps-text")!).paddingTop);
  const grownLine = 20;
  await userEvent.dragAndDrop(knob, panel, {
    targetPosition: {
      x: column.right - 2 - panelBox.left,
      y: firstLine + (grownLine + 0.5) * knobAndRail().lineHeight - panelBox.top,
    },
  });
  await vi.waitFor(() => expect(knobAndRail().line).toBeCloseTo(grownLine, 2));
  const scroller = document.querySelector(".prompt-steer")!.parentElement as HTMLElement;
  scroller.scrollTop = scroller.scrollHeight;
  expect(scroller.scrollTop).toBeGreaterThan(100);
  document.querySelector(".ps-draft-input")?.dispatchEvent(new Event("input"));
  await vi.waitFor(() => {
    const { line, lineHeight, rail } = knobAndRail();
    expect(Math.abs(line - grownLine) * lineHeight).toBeLessThanOrEqual(1);
    expect(Math.abs(rail)).toBeLessThanOrEqual(1);
  });
  const close = page.getByRole("button", { name: "Close", exact: true }).element();
  const { x, y, width, height } = close.getBoundingClientRect();
  expect(document.elementFromPoint(x + width / 2, y + height / 2)?.closest("button")).toBe(close);
  await userEvent.click(close);
  await expect.element(panel).not.toBeInTheDocument();
});

it("steers the running turn from Steer… in the Steer menu: sends once, keeps the draft, and falls back to the draft when the turn ends", async () => {
  await page.viewport(1400, 800);
  const thread = threadWithHistory("thread-steer-turn", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  const draft = await renderThread(thread);
  const panel = page.getByRole("region", { name: "Prompt Steer" });
  const steerTurn = page.getByRole("button", { name: "Steer turn" });
  const steers = () =>
    dispatchedCommands().filter((command) => command.type === "message.dispatch");

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("my half-written draft");
  await vi.waitFor(() => expect(draft()).toBe("my half-written draft"));
  const running = { ...thread.runs[0]!, status: "running" as const, completedAt: null };
  await act(() => emitThreadEvent(thread.id, { type: "run.updated", payload: running }));
  // With a draft in the composer, the send button offers to steer the running turn.
  await expect.element(page.getByRole("button", { name: "Steer message" })).toBeVisible();

  // Steer… in the Steer menu opens the panel with an empty draft and the action that steers the turn.
  await page.getByRole("button", { name: "Steer", exact: true }).click();
  await page.getByRole("menuitem", { name: "Steer…" }).click();
  await expect.element(steerTurn).toBeVisible();
  await expect.element(panel.getByText("Steer the running turn")).toBeVisible();
  const draftInput = document.querySelector(".ps-draft-input") as HTMLInputElement;
  expect(draftInput.value).toBe("");
  await userEvent.type(draftInput, "keep the reply short");
  const compiled = document.querySelector(".ps-compiled-text")?.textContent ?? "";
  expect(compiled).toContain("keep the reply short");

  // Pressed twice, it sends once, into the running turn, and the composer draft stays as it was.
  const button = steerTurn.element() as HTMLButtonElement;
  button.click();
  button.click();
  await expect.element(panel).not.toBeInTheDocument();
  await vi.waitFor(() => expect(steers()).toHaveLength(1));
  // The steer goes out as a steer of the running turn, which the server delivers into it.
  expect(steers()[0]).toMatchObject({ text: compiled, deliveryIntent: "steer" });
  expect(draft()).toBe("my half-written draft");

  // The turn ends while the panel is open: the action falls back to Use prompt, the prompt stays,
  // and it goes into the draft after what was there, not into a turn.
  await page.getByRole("button", { name: "Steer", exact: true }).click();
  await page.getByRole("menuitem", { name: "Steer…" }).click();
  await expect.element(steerTurn).toBeVisible();
  const secondInput = document.querySelector(".ps-draft-input") as HTMLInputElement;
  await userEvent.type(secondInput, "use simpler words");
  const written = document.querySelector(".ps-compiled-text")?.textContent ?? "";
  const completed = { ...thread.runs[0]!, status: "completed" as const };
  await act(() => emitThreadEvent(thread.id, { type: "run.updated", payload: completed }));
  const useButton = page.getByRole("button", { name: "Use prompt" });
  await expect.element(useButton).toBeVisible();
  await expect.element(steerTurn).not.toBeInTheDocument();
  expect(secondInput.isConnected && secondInput.value).toBe("use simpler words");
  expect(document.querySelector(".ps-compiled-text")?.textContent).toBe(written);
  await useButton.click();
  await expect.element(panel).not.toBeInTheDocument();
  await vi.waitFor(() => expect(draft()).toContain(written));
  expect(draft()?.startsWith("my half-written draft")).toBe(true);
  expect(steers()).toHaveLength(1);
});

/** Renders the app on `thread`; returns a reader of the thread's composer draft. */
async function renderThread(thread: FakeThread) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  onTestFinished(() => app[Symbol.asyncDispose]());
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  return () =>
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id))
      ?.prompt;
}

/** Which text line the main knob's center sits on (a whole number when on a line's middle), and how far the rail's top sits from the first line. */
function knobAndRail() {
  const text = document.querySelector(".ps-text") as HTMLElement;
  const style = getComputedStyle(text);
  const lineHeight = parseFloat(style.lineHeight);
  const firstLineTop = text.getBoundingClientRect().top + parseFloat(style.paddingTop);
  const knob = (document.querySelector(".ps-pointer") as HTMLElement).getBoundingClientRect();
  const rail = (document.querySelector(".ps-rail") as HTMLElement).getBoundingClientRect();
  return {
    line: (knob.top + knob.height / 2 - firstLineTop) / lineHeight - 0.5,
    lineHeight,
    rail: rail.top - firstLineTop,
  };
}
