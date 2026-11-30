import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import { totalTokens, type UsageRecord } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";

import { AcpRegistrySettings } from "../settings.ts";
import { ompUsageReader } from "./ompUsage.ts";

const decodeSettings = Schema.decodeUnknownSync(AcpRegistrySettings);

const usage = {
  input: 4,
  output: 157,
  cacheRead: 30,
  cacheWrite: 26248,
  totalTokens: 26439,
  cost: { input: 0.000016, output: 0.00314, cacheRead: 0, cacheWrite: 0.209984, total: 0.21314 },
  cttl: { ephemeral1h: 26248 },
};

// Shapes copied from an OMP 19.2.1 journal.
const sessionLines = [
  { type: "title", v: 1, title: "", updatedAt: "2026-11-29T22:51:00.000Z" },
  {
    type: "session",
    version: 3,
    id: "019e2b51-parent",
    timestamp: "2026-11-29T22:51:00.000Z",
    cwd: "/work",
  },
  { type: "model_change", id: "m1", timestamp: "2026-11-29T22:51:01.000Z", model: "x" },
  {
    type: "message",
    id: "3b2eebee",
    parentId: "ef20a58c",
    timestamp: "2026-11-29T22:51:26.469Z",
    message: {
      role: "assistant",
      provider: "anthropic",
      model: "claude-opus-5-5",
      api: "anthropic-messages",
      responseModel: null,
      usage,
    },
  },
  {
    type: "model_usage",
    id: "side1",
    parentId: "3b2eebee",
    timestamp: "2026-11-29T22:52:00.000Z",
    runtime: { version: "19.2.1" },
    purpose: "skill-description",
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-opus-5-5",
    usage: { ...usage, cacheRead: 0, cacheWrite: 0, cost: { ...usage.cost, total: 0.01 } },
  },
  {
    type: "message",
    id: "tool1",
    timestamp: "2026-11-29T22:52:01.000Z",
    message: { role: "toolResult", toolName: "task", details: { usage } },
  },
  { type: "custom", id: "c1", timestamp: "2026-11-29T22:52:02.000Z", customType: "x" },
];

const parseJournal = (lines: readonly unknown[]): UsageRecord[] => {
  if (ompUsageReader.kind !== "transcripts") throw new Error("Expected a transcript reader");
  const { format } = ompUsageReader;
  const state = format.state?.initial();
  return lines.flatMap((line) => format.parseLine(JSON.stringify(line), state));
};

describe("ompUsageReader", () => {
  it("counts assistant usage with a null responseModel and model_usage side calls once", () => {
    const records = parseJournal(sessionLines);
    expect(
      records.map(({ provider, model, rateModel, sessionId }) => [
        provider,
        model,
        rateModel,
        sessionId,
      ]),
    ).toEqual([
      ["omp", "anthropic/claude-opus-5-5", "claude-opus-5-5", "019e2b51-parent"],
      ["omp", "anthropic/claude-opus-5-5", "claude-opus-5-5", "019e2b51-parent"],
    ]);
    const [assistant, side] = records;
    // Uncached input, cache reads, and cache writes are disjoint; their sum is the input total.
    expect(assistant?.totals).toEqual({
      uncachedInputTokens: 4,
      cachedInputTokens: 30,
      cacheCreationTokens: 26248,
      outputTokens: 157,
      reasoningTokens: 0,
    });
    expect(assistant && totalTokens(assistant.totals)).toBe(26439);
    expect(assistant?.reportedCostUsd).toBe(0.21314);
    expect(side?.totals.cacheCreationTokens).toBe(0);
    expect(side?.reportedCostUsd).toBe(0.01);
  });

  it("yields nothing for the change log and tool output kept beside subagent journals", () => {
    expect(
      parseJournal([
        { type: "change", id: "ch1", timestamp: "2026-11-29T22:53:00.000Z", path: "a.ts" },
        { type: "commit", id: "co1", timestamp: "2026-11-29T22:53:01.000Z", sha: "abc" },
        { kind: "row", usage: "not a usage record" },
      ]),
    ).toEqual([]);
  });

  it("reads only local omp instances of the ACP Registry", () => {
    expect(ompUsageReader.readsInstance).toBeDefined();
    const reads = (config: unknown) => ompUsageReader.readsInstance?.(decodeSettings(config));
    expect(reads({ source: "local", commandPath: "omp", commandArgs: ["acp"] })).toBe(true);
    expect(
      reads({
        source: "local",
        commandPath: "C:\\Program Files\\T3 Code OHMP\\resources\\ohmp\\omp.exe",
        commandArgs: ["acp"],
      }),
    ).toBe(true);
    expect(reads({ source: "registry", agentId: "devin" })).toBe(false);
    expect(reads({ source: "registry", agentId: "omp" })).toBe(false);
    expect(reads({ source: "local", commandPath: "/usr/bin/opencode" })).toBe(false);
  });

  it.effect.each([
    [{}, ".omp/agent/sessions"],
    [{ PI_CONFIG_DIR: ".omp-work" }, ".omp-work/agent/sessions"],
    [{ PI_CODING_AGENT_DIR: "~/agent-dir" }, "agent-dir/sessions"],
    [{ PI_CODING_AGENT_SESSION_DIR: "~/session-dir" }, "session-dir"],
  ] as const)("resolves the sessions folder for %o", ([environment, relative]) =>
    Effect.gen(function* () {
      if (ompUsageReader.kind !== "transcripts") throw new Error("Expected a transcript reader");
      const path = yield* Path.Path;
      const directories = yield* ompUsageReader.directories(
        {
          instanceId: ProviderInstanceId.make("acpRegistry_ohmp"),
          configured: true,
          config: decodeSettings({ source: "local", commandPath: "omp" }),
          environment,
        },
        { awaitRefresh: false },
      );
      expect(directories).toEqual([{ dir: path.join("/test-home", relative) }]);
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.HomeDirectory, "/test-home"),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
  );
});
