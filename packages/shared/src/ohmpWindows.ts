import { win32 } from "node:path";

export const OHMP_WINDOWS = {
  name: "T3 Code OHMP",
  packageName: "t3-code-ohmp",
  appId: "io.github.zebwithb.t3codeohmp",
} as const;

/** The desktop and its Electron-as-Node backend run the same installed executable. */
export function bundledOhmpPath(executable: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32" || win32.basename(executable).toLowerCase() !== `${OHMP_WINDOWS.name}.exe`.toLowerCase()) return undefined;
  return win32.join(win32.dirname(executable), "resources", "ohmp", "omp.exe");
}
