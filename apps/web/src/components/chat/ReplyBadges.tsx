import type { RunId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import type { TurnDiffSummary } from "../../types";
import { Badge } from "../ui/badge";

const READ_WORDS_PER_MINUTE = 230;

/** Files the reply's run changed, by its checkpoint; null when unknown or none. */
export function replyChangedFileCount(
  summaries: ReadonlyArray<TurnDiffSummary>,
  runId: RunId | null,
): number | null {
  if (runId === null) return null;
  const count = summaries.find((summary) => summary.runId === runId)?.filesTotal?.count;
  return count === undefined || count === 0 ? null : count;
}

/** Reading time at 230 words per minute: seconds under one minute, whole minutes from there. */
export function replyReadTime(
  text: string,
):
  | { readonly unit: "s"; readonly value: number }
  | { readonly unit: "min"; readonly value: number }
  | null {
  const words = text.split(/\s+/).filter((word) => word.length > 0).length;
  if (words === 0) return null;
  if (words < READ_WORDS_PER_MINUTE) {
    const seconds = Math.round((words * 60) / READ_WORDS_PER_MINUTE);
    return { unit: "s", value: Math.min(59, Math.max(1, seconds)) };
  }
  return { unit: "min", value: Math.round(words / READ_WORDS_PER_MINUTE) };
}

export function ReplyBadges({
  text,
  runId,
  turnDiffSummaries,
}: {
  text: string;
  runId: RunId | null;
  turnDiffSummaries: ReadonlyArray<TurnDiffSummary>;
}) {
  const gt = useGT();
  const fileCount = replyChangedFileCount(turnDiffSummaries, runId);
  const readTime = replyReadTime(text);
  if (fileCount === null && readTime === null) return null;

  return (
    <span className="flex items-center gap-1" data-reply-badges="true">
      {fileCount !== null ? (
        <Badge variant="outline" size="sm">
          {gt("{count, plural, one {{count} file changed} other {{count} files changed}}", {
            count: fileCount,
          })}
        </Badge>
      ) : null}
      {readTime !== null ? (
        <Badge variant="outline" size="sm">
          {readTime.unit === "s"
            ? gt("{count} s read", { count: readTime.value })
            : gt("{count} min read", { count: readTime.value })}
        </Badge>
      ) : null}
    </span>
  );
}
