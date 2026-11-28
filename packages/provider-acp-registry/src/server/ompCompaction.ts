import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts";
import type { AcpAdapterV2ExtensionContext } from "@t3tools/provider-acp/server/adapter";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const OmpCompactionStart = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  action: TrimmedNonEmptyString,
});

const OmpCompactionEnd = Schema.Struct({
  ...OmpCompactionStart.fields,
  aborted: Schema.Boolean,
  skipped: Schema.optionalKey(Schema.Boolean),
  errorMessage: Schema.optionalKey(Schema.String),
  tokensBefore: Schema.optionalKey(NonNegativeInt),
});

export const registerOmpAcpExtensions = (context: AcpAdapterV2ExtensionContext) =>
  Effect.gen(function* () {
    yield* context.runtime.handleExtNotification(
      "_omp/compaction/start",
      OmpCompactionStart,
      (event) => context.reportCompactionActivity({ ...event, status: "running" }),
    );
    yield* context.runtime.handleExtNotification("_omp/compaction/end", OmpCompactionEnd, (event) =>
      Effect.gen(function* () {
        if (event.aborted || event.skipped) {
          return yield* context.reportCompactionActivity({ ...event, status: "cancelled" });
        }
        if (event.errorMessage !== undefined) {
          return yield* context.reportCompactionActivity({
            ...event,
            status: "failed",
            error: event.errorMessage,
          });
        }
        if (event.tokensBefore === undefined) {
          return yield* context.reportCompactionActivity({ ...event, status: "interrupted" });
        }
        // A result still invalidates context delivery if no active turn owns the activity.
        yield* context.markSessionCompacted(event.sessionId);
        yield* context.reportCompactionActivity({
          ...event,
          status: "completed",
          tokensBefore: event.tokensBefore,
        });
      }),
    );
  });
