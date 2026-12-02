// Types for the library build (`npm run build:lib`). Keep in step with `PromptSteerOptions` and `PromptSteer` in src/text/mount.ts.
// Prompt Steer is adapted from Spaceship IDE by Chuanqi Sun (MIT License).

export type PromptSteerOptions = {
  initialDraft?: string
  /** Called with the compiled prompt whenever the user presses the action button. */
  onPrompt?: (text: string) => void
  /** Start in live mode, calling the saved model endpoint, instead of the simulator. */
  live?: boolean
  /** Play interaction sounds and show the sound toggle. When false, no AudioContext or unlock listeners are created. Default true. */
  sound?: boolean
  /** Label of the button that hands the compiled prompt to `onPrompt`. Default "Copy". */
  actionLabel?: string
  /** Also write the compiled prompt to the clipboard when the button is pressed. Default true. */
  copy?: boolean
}

export type PromptSteer = {
  destroy(): void
  /** Renames the action button in place, keeping the draft, the text and the dials; e.g. when what the action does changes. */
  setActionLabel(label: string): void
}

/**
 * Replaces `root`'s children with the tool. `root` fills the height its container gives it. It shows two columns when wide, and stacks the prompt
 * to send below the text when narrow, as in a side panel. The window or any ancestor may scroll it. No ancestor may be transformed or contained,
 * as the pointer layer is fixed to the window.
 * Import `prompt-steer.css` alongside. Client only: the module reads localStorage and document when imported.
 */
export declare function mountPromptSteer(root: HTMLElement, options?: PromptSteerOptions): PromptSteer
