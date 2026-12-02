import "~/index.css";

import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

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

it("steers the draft in a full-window overlay: Use prompt replaces the draft, Esc keeps it, a tall layout scrolls", async () => {
  // The tool lays out a draft column beside a side panel, so it needs a desktop-sized window.
  await page.viewport(1280, 800);
  const thread = threadWithHistory("thread-prompt-steer", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const draft = () =>
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id))
      ?.prompt;
  const overlay = page.getByRole("dialog", { name: "Steer prompt" });
  const useButton = page.getByRole("button", { name: "Use prompt" });

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("fix the login timeout");
  await vi.waitFor(() => expect(draft()).toBe("fix the login timeout"));

  // The button opens the overlay on the body, and the tool mounts with the draft.
  await page.getByRole("button", { name: "Steer prompt" }).click();
  await expect.element(useButton).toBeVisible();
  expect(overlay.element().parentElement).toBe(document.body);
  expect((document.querySelector(".ps-draft-input") as HTMLInputElement).value).toBe(
    "fix the login timeout",
  );
  const compiled = document.querySelector(".ps-compiled-text")?.textContent ?? "";
  expect(compiled).toContain("fix the login timeout");
  expect(compiled).not.toBe("fix the login timeout");

  // Use prompt puts the compiled text in the draft and closes the overlay.
  await useButton.click();
  await expect.element(overlay).not.toBeInTheDocument();
  await vi.waitFor(() => expect(draft()).toBe(compiled));
  expect(document.querySelector(".prompt-steer")).toBeNull();

  // Esc closes it again and leaves the draft as it was.
  await page.getByRole("button", { name: "Steer prompt" }).click();
  await expect.element(useButton).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(overlay).not.toBeInTheDocument();
  expect(draft()).toBe(compiled);
  expect(document.documentElement.hasAttribute("data-cursor")).toBe(false);

  // A grown prompt in a short window is taller than the overlay, which scrolls. Close stays in
  // view, and the knob and the rail stay on the text when the tool lays out again while scrolled.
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
  const column = (document.querySelector(".ps-text") as HTMLElement).getBoundingClientRect();
  await userEvent.dragAndDrop(knob, overlay, {
    targetPosition: { x: column.right - 2, y: 700 },
  });
  await page.viewport(1280, 400);
  // The resize lays the knob out again, on its line's middle.
  await vi.waitFor(() => expect(knobAndRail().line % 1).toBeCloseTo(0, 2));
  const grownLine = Math.round(knobAndRail().line);
  const layer = overlay.element() as HTMLElement;
  layer.scrollTop = layer.scrollHeight;
  expect(layer.scrollTop).toBeGreaterThan(100);
  window.dispatchEvent(new Event("resize"));
  document.querySelector(".ps-draft-input")?.dispatchEvent(new Event("input"));
  await vi.waitFor(() => {
    const { line, lineHeight, rail } = knobAndRail();
    expect(Math.abs(line - grownLine) * lineHeight).toBeLessThanOrEqual(1);
    expect(Math.abs(rail)).toBeLessThanOrEqual(1);
  });
  const close = page.getByRole("button", { name: "Close" }).element();
  const { x, y, width, height } = close.getBoundingClientRect();
  expect(document.elementFromPoint(x + width / 2, y + height / 2)?.closest("button")).toBe(close);
  await userEvent.keyboard("{Escape}");
  await expect.element(overlay).not.toBeInTheDocument();
});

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
