import { isOmpNativeSubagentId, TrimmedNonEmptyString } from "@t3tools/contracts";
import type { AcpAdapterV2Flavor } from "@t3tools/provider-acp/server/adapter";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const CAPABILITY = "omp.nativeSubagents";
const UPDATE_METHOD = "_omp/subagent/update";
const CANCEL_METHOD = "_omp/subagent/cancel";
const VERSION = 1;

export const ompSubagentClientCapabilities = { [CAPABILITY]: { version: VERSION } };

const Capability = Schema.Struct({ version: Schema.Literal(VERSION) });
const CancelResponse = Schema.Struct({ accepted: Schema.Boolean });
const isCapability = Schema.is(Capability);
const isCancelResponse = Schema.is(CancelResponse);
const Id = Schema.String.check(Schema.isMaxLength(1_024), Schema.isPattern(/^[^\s\p{Cc}]+$/u));
const fields = {
  version: Schema.Literal(VERSION),
  sessionId: Id,
  parentSessionId: Id,
  childSessionId: Schema.String.check(Schema.makeFilter(isOmpNativeSubagentId)),
};
const Update = Schema.Union([
  Schema.Struct({
    ...fields,
    kind: Schema.Literal("started"),
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    model: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  }),
  Schema.Struct({
    ...fields,
    kind: Schema.Literal("activity"),
    itemId: Id,
    label: Schema.String.check(Schema.isPattern(/^[\w.-]{1,128}$/)),
    status: Schema.Literals(["running", "completed", "failed"]),
  }),
  Schema.Struct({
    ...fields,
    kind: Schema.Literal("finished"),
    status: Schema.Literals(["completed", "failed", "cancelled"]),
    result: Schema.NullOr(Schema.String.check(Schema.isMaxLength(8_192))),
  }),
]);
const decodeUpdate = Schema.decodeUnknownOption(Update, { onExcessProperty: "error" });

export const ompNativeSubagents: NonNullable<AcpAdapterV2Flavor["nativeSubagents"]> = {
  supported: (initialized) => isCapability(initialized.agentCapabilities?._meta?.[CAPABILITY]),
  register: (runtime, report) =>
    runtime.handleExtNotification(UPDATE_METHOD, Schema.Unknown, (payload) => {
      const notice = decodeUpdate(payload);
      return Option.isSome(notice) ? report(notice.value) : Effect.void;
    }),
  cancel: (runtime, { sessionId, childSessionId }) =>
    runtime
      .extensionRequest(CANCEL_METHOD, { version: VERSION, sessionId, childSessionId })
      .pipe(Effect.map((response) => isCancelResponse(response) && response.accepted)),
};
