# Prompt Steer (vendored build)

Built output of Prompt Steer, copied here as is. Do not edit these files by hand. Rebuild and copy them again.

- Origin: local repository `prompt-steer` (`C:/Users/Zeb/source/prompt-steer-live`), branch `ps-live-fixes`, commit `1a1cf50`: no `:has()` on `html`, so the host page is not restyled whole on every hover after the tool opens.
- Build: `npm run build:lib` writes `dist-lib/prompt-steer.js`, `dist-lib/prompt-steer.css` and `dist-lib/prompt-steer.d.ts`. Line endings were changed to LF when copied.
- Prompt Steer is adapted from [Spaceship IDE](https://github.com/chuanqisun/spaceship) by Chuanqi Sun, MIT License: see `LICENSE`.
- The bundle includes [Pretext](https://github.com/chenglou/pretext) (MIT, `LICENSE.pretext`) and the JetBrains Mono font from [Fontsource](https://github.com/fontsource/font-files) (SIL Open Font License 1.1, `LICENSE.jetbrains-mono`).

Used by `apps/web/src/components/chat/PromptSteerPanel.tsx`.
