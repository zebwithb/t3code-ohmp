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

export type PromptSteer = { destroy(): void }

/**
 * Replaces `root`'s children with the tool. `root` needs no positioned or transformed ancestor and no inner scroll container.
 * Import `prompt-steer.css` alongside. Client only: the module reads localStorage and document when imported.
 */
export declare function mountPromptSteer(root: HTMLElement, options?: PromptSteerOptions): PromptSteer
