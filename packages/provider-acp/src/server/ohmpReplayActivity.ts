import type { ProviderAdapterV2HistoricalActivity } from "@t3tools/provider-core/server/ProviderAdapter";
import type { SessionNotification } from "effect-acp/compat";

type Update = SessionNotification["update"];

const MAX_TEXT = 4_000;
const MAX_STEPS = 100;
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && /^[^\s\p{Cc}]+$/u.test(value);
}

export function isOhmpHistoryFrame(update: Update): boolean {
  switch (update.sessionUpdate) {
    case "user_message_chunk":
    case "agent_message_chunk":
    case "agent_thought_chunk":
    case "user_message":
    case "agent_message":
    case "agent_thought":
    case "tool_call":
    case "tool_call_update":
    case "plan":
    case "plan_update":
    case "plan_removed":
      return true;
    default:
      return false;
  }
}

export function hasOhmpReplayMarker(update: Update): boolean {
  return "_meta" in update && isRecord(update._meta) && "ohmpReplay" in update._meta;
}

function replayMetadata(update: Update) {
  const meta = "_meta" in update && isRecord(update._meta) ? update._meta.ohmpReplay : undefined;
  if (
    !isRecord(meta) ||
    meta.version !== 1 ||
    !boundedId(meta.entryId) ||
    !boundedId(meta.callId) ||
    typeof meta.recordedAt !== "string" ||
    !UTC_TIMESTAMP.test(meta.recordedAt)
  )
    return undefined;
  const milliseconds = Date.parse(meta.recordedAt);
  if (!Number.isFinite(milliseconds)) return undefined;
  const recordedAt = new Date(milliseconds).toISOString();
  const canonical = meta.recordedAt.replace(
    /(?:\.(\d{1,3}))?Z$/,
    (_, fraction: string | undefined) => `.${(fraction ?? "").padEnd(3, "0")}Z`,
  );
  if (recordedAt !== canonical) return undefined;
  return { entryId: meta.entryId, recordedAt, callId: meta.callId };
}

function* publicToolText(content: unknown) {
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!isRecord(block) || block.type !== "content") continue;
    const value = block.content;
    if (!isRecord(value) || value.type !== "text" || typeof value.text !== "string") continue;
    const audience = isRecord(value.annotations) ? value.annotations.audience : undefined;
    if (audience !== undefined && (!Array.isArray(audience) || !audience.includes("user"))) {
      continue;
    }
    yield value.text.slice(0, MAX_TEXT).trim();
  }
}

function publicToolOutput(content: unknown, startText: ReadonlySet<string>): string | undefined {
  let output = "";
  for (const text of publicToolText(content)) {
    if (text.length === 0 || startText.has(text)) continue;
    output += (output ? "\n" : "") + text.slice(0, MAX_TEXT - output.length);
    if (output.length >= MAX_TEXT) break;
  }
  return output.slice(0, MAX_TEXT).trim() || undefined;
}

export function makeOhmpReplayActivity() {
  let nativeSessionId: string | undefined;
  const items: ProviderAdapterV2HistoricalActivity[] = [];
  const identities = new Set<string>();
  const starts = new Map<string, { name: string; displayText: ReadonlySet<string> }>();
  const todoResults = new Map<string, string>();

  return {
    record(sessionId: string, update: Update, afterMessageCount: number) {
      if (
        update.sessionUpdate !== "tool_call" &&
        update.sessionUpdate !== "tool_call_update" &&
        update.sessionUpdate !== "plan"
      )
        return;
      if (nativeSessionId !== undefined && sessionId !== nativeSessionId) return;
      const meta = replayMetadata(update);
      if (meta === undefined) return;
      if (update.sessionUpdate !== "plan" && update.toolCallId !== meta.callId) return;
      const identity = JSON.stringify([update.sessionUpdate, meta.entryId, meta.callId]);
      if (identities.has(identity)) return;
      const resultIdentity = JSON.stringify([meta.entryId, meta.callId]);
      const base = { ...meta, afterMessageCount };
      if (update.sessionUpdate === "tool_call") {
        const name = update.name;
        if (!boundedId(name) || name.length > 128 || starts.has(meta.callId)) {
          return;
        }
        // OHMP keeps coordination writes off ACP. Also reject the pinned private
        // scheme if a provider mistakenly marks a start for it.
        if (
          name === "write" &&
          isRecord(update.rawInput) &&
          typeof update.rawInput.path === "string" &&
          /^agent:/i.test(update.rawInput.path.trim())
        ) {
          return;
        }
        // The OHMP result can repeat display text derived from arguments.
        // Keep those strings only long enough to remove them from the result.
        starts.set(meta.callId, {
          name,
          displayText: new Set(publicToolText(update.content?.slice(0, 8))),
        });
        items.push({ ...base, kind: "tool_start", name });
      } else if (update.sessionUpdate === "tool_call_update") {
        const start = starts.get(meta.callId);
        if (start === undefined || (update.status !== "completed" && update.status !== "failed"))
          return;
        const { name } = start;
        if (update.name != null && update.name !== name) return;
        const output = publicToolOutput(update.content, start.displayText);
        if (name === "todo" && update.status === "completed") {
          todoResults.set(resultIdentity, meta.recordedAt);
        }
        items.push({
          ...base,
          kind: "tool_result",
          name,
          status: update.status,
          ...(output === undefined ? {} : { output }),
        });
      } else {
        if (todoResults.get(resultIdentity) !== meta.recordedAt) return;
        const steps = update.entries.slice(0, MAX_STEPS).flatMap((entry, index) => {
          const text = entry.content.slice(0, MAX_TEXT).trim();
          if (
            text.length === 0 ||
            (entry.status !== "pending" &&
              entry.status !== "in_progress" &&
              entry.status !== "completed")
          )
            return [];
          return [
            {
              id: `acp-step-${index + 1}`,
              text,
              status:
                entry.status === "in_progress"
                  ? "running"
                  : entry.status === "completed"
                    ? "completed"
                    : "pending",
            } as const,
          ];
        });
        items.push({ ...base, kind: "todo_list", steps });
      }
      nativeSessionId = sessionId;
      identities.add(identity);
    },
    snapshot(sessionId: string, messageCounts: ReadonlyArray<number>) {
      if (nativeSessionId !== sessionId) return undefined;
      return {
        nativeSessionId,
        items: items.map((item) => ({
          ...item,
          afterMessageCount: messageCounts[item.afterMessageCount] ?? 0,
        })),
      };
    },
  };
}
