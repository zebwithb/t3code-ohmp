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

it("steers the draft in a full-window overlay: Use prompt replaces the draft, Esc keeps it", async () => {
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
});
