import { RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { TurnDiffSummary } from "../../types";
import { replyChangedFileCount, replyReadTime } from "./ReplyBadges";

function summary(runId: string, count: number | undefined): TurnDiffSummary {
  return {
    runId: RunId.make(runId),
    checkpointTurnCount: 1,
    checkpointRef: "ref" as TurnDiffSummary["checkpointRef"],
    status: "ready",
    files: [],
    ...(count === undefined ? {} : { filesTotal: { count, additions: 0, deletions: 0 } }),
    assistantMessageId: null,
    completedAt: "2026-12-02T00:00:00.000Z",
  };
}

function words(count: number): string {
  return Array.from({ length: count }, () => "word").join(" ");
}

describe("replyChangedFileCount", () => {
  const summaries = [summary("run-a", 3), summary("run-b", 0), summary("run-c", undefined)];

  it("reads the summary of the reply's own run", () => {
    expect(replyChangedFileCount(summaries, RunId.make("run-a"))).toBe(3);
  });

  it("hides when the run changed no files, has no total, or has no summary", () => {
    expect(replyChangedFileCount(summaries, RunId.make("run-b"))).toBeNull();
    expect(replyChangedFileCount(summaries, RunId.make("run-c"))).toBeNull();
    expect(replyChangedFileCount(summaries, RunId.make("run-d"))).toBeNull();
    expect(replyChangedFileCount(summaries, null)).toBeNull();
  });
});

describe("replyReadTime", () => {
  it("counts seconds under one minute and minutes from one minute", () => {
    expect(replyReadTime("")).toBeNull();
    expect(replyReadTime(words(1))).toEqual({ unit: "s", value: 1 });
    expect(replyReadTime(words(77))).toEqual({ unit: "s", value: 20 });
    expect(replyReadTime(words(229))).toEqual({ unit: "s", value: 59 });
    expect(replyReadTime(words(230))).toEqual({ unit: "min", value: 1 });
    expect(replyReadTime(words(690))).toEqual({ unit: "min", value: 3 });
  });
});
