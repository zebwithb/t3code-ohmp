import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import type { ProviderUsageReader } from "@t3tools/provider-core/server/usage";
import {
  makePiJournalUsageFormat,
  piHome,
  piJournalRateModel,
  resolvePiSessionsDir,
} from "@t3tools/provider-pi/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { isOmpAcpSettings, type AcpRegistrySettings } from "../settings.ts";

/**
 * OMP is a Pi fork with the same session journal. Subagent journals sit in a folder named after
 * their parent session and carry their own spend, so the recursive scan counts each call once.
 */
export const ompUsageReader: ProviderUsageReader<AcpRegistrySettings, Path.Path> = {
  kind: "transcripts",
  provider: "omp",
  format: makePiJournalUsageFormat("omp"),
  rateModel: piJournalRateModel,
  readsInstance: isOmpAcpSettings,
  directories: Effect.fn("ompUsageReader.directories")(function* ({ environment }) {
    const path = yield* Path.Path;
    const home = piHome(environment, yield* HostProcess.HomeDirectory, yield* HostProcess.Platform);
    // OMP keeps Pi's directory variables; only its default folder (PI_CONFIG_DIR) differs.
    const configDirName = environment.PI_CONFIG_DIR?.trim() || ".omp";
    return [{ dir: resolvePiSessionsDir(environment, home, path, configDirName) }];
  }),
};
