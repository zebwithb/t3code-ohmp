import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const [executable, ...prefix] = process.argv.slice(2);
assert(executable, "Pass omp.exe, or bun.exe followed by the absolute path to the patched cli.ts.");

function sample(input, output, cachedRead) {
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: input + output,
    prompt_tokens_details: { cached_tokens: cachedRead },
  };
}

test("OHMP ACP keeps child tokens in the legacy ledger and scopes the root responses", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-acp-accounting-"));
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  const calls = [];
  const unexpected = [];
  const updates = [];
  const heldRequest = Promise.withResolvers();
  const task = {
    id: "call_scoped_accounting",
    type: "function",
    function: {
      name: "task",
      arguments: JSON.stringify({
        context: "Synthetic fixture task.",
        tasks: [{ name: "usage", agent: "task", task: "Reply with child fixture text." }],
      }),
    },
  };
  const read = {
    id: "call_fixture_read",
    type: "function",
    function: { name: "read", arguments: JSON.stringify({ path: "fixture.txt" }) },
  };
  const script = [
    { model: "parent", text: "Starting child", task, usage: sample(120, 8, 32) },
    { model: "child", text: "Child fixture text", usage: sample(901, 59, 117) },
    { model: "parent", text: "Root fixture text", usage: sample(148, 16, 19) },
    { model: "parent", text: "Reply after resume", usage: sample(92, 6, 9) },
    { model: "parent", retry: true },
    { model: "parent", text: "Reply after retry", usage: sample(81, 5, 8) },
    { model: "parent", text: "Reply without counts" },
    { model: "parent", text: "Reading a file", task: read, usage: sample(97, 13, 12) },
    { model: "parent", hold: true },
    { model: "parent", text: "Reply after cancel", usage: sample(79, 4, 6) },
  ];
  const server = createServer(async (request, response) => {
    try {
      const body = [];
      for await (const chunk of request) body.push(chunk);
      const payload = JSON.parse(Buffer.concat(body).toString());
      const index = calls.length;
      const step = script[index];
      calls.push(payload.model);
      assert.equal(new URL(request.url, "http://127.0.0.1").pathname, "/v1/chat/completions");
      assert.equal(payload.model, step?.model, "Model request " + index);
      if (step.retry) {
        response.writeHead(502).end("Synthetic retryable error");
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      if (step.hold) {
        response.flushHeaders();
        heldRequest.resolve();
        return;
      }
      const base = { id: "fixture-" + index, object: "chat.completion.chunk", created: 1, model: step.model };
      for (const chunk of [
        { choices: [{ index: 0, delta: { role: "assistant", content: step.text }, finish_reason: null }] },
        ...(step.task ? [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...step.task }] }, finish_reason: null }] }] : []),
        { choices: [{ index: 0, delta: {}, finish_reason: step.task ? "tool_calls" : "stop" }] },
        ...(step.usage ? [{ choices: [], usage: step.usage }] : []),
      ]) {
        response.write("data: " + JSON.stringify({ ...base, ...chunk }) + "\n\n");
      }
      response.end("data: [DONE]\n\n");
    } catch (error) {
      unexpected.push(String(error));
      response.writeHead(400).end("Unexpected fixture request");
    }
  });

  let child;
  let exited;
  try {
    await Promise.all([mkdir(workspace), mkdir(agentDir)]);
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    await writeFile(join(workspace, "fixture.txt"), "Synthetic fixture file");
    await writeFile(join(agentDir, "models.yml"), JSON.stringify({
      providers: {
        fixture: {
          baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
          api: "openai-completions",
          auth: "none",
          models: ["parent", "child"].map((id) => ({ id, name: id, contextWindow: 32768, maxTokens: 1024, reasoning: false })),
        },
      },
    }));
    await writeFile(join(agentDir, "config.yml"), JSON.stringify({
      async: { enabled: false },
      retry: { enabled: true, maxRetries: 2, baseDelayMs: 10 },
      defaultThinkingLevel: "off",
      task: { agentModelOverrides: { task: "fixture/child:off" } },
    }));

    child = spawn(resolve(executable), [...prefix, "acp", "--no-extensions"], {
      cwd: workspace,
      env: {
        SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR,
        COMSPEC: process.env.COMSPEC,
        USERPROFILE: root,
        HOME: root,
        APPDATA: root,
        LOCALAPPDATA: root,
        XDG_CACHE_HOME: root,
        XDG_CONFIG_HOME: root,
        XDG_DATA_HOME: root,
        TEMP: root,
        TMP: root,
        PI_CONFIG_DIR: ".omp-fixture",
        PI_CODING_AGENT_DIR: agentDir,
        HTTP_PROXY: "http://127.0.0.1:1",
        HTTPS_PROXY: "http://127.0.0.1:1",
        ALL_PROXY: "http://127.0.0.1:1",
        NO_PROXY: "127.0.0.1",
        DO_NOT_TRACK: "1",
      },
      windowsHide: true,
    });
    const pending = new Map();
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    exited = new Promise((done) => child.once("close", (code) => {
      for (const { reject } of pending.values()) reject(new Error("OHMP exited " + code + "\n" + stderr));
      done(code);
    }));
    const send = (frame) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
    let nextId = 0;
    function rpc(method, params) {
      const id = ++nextId;
      const deferred = Promise.withResolvers();
      pending.set(id, deferred);
      send({ id, method, params });
      return Promise.race([
        deferred.promise,
        delay(25_000, undefined, { ref: false }).then(() => {
          throw new Error(method + " timed out. " + JSON.stringify({ calls, unexpected, stderr }));
        }),
      ]);
    }
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      const frame = JSON.parse(line);
      // This client did not negotiate native children. The existing task/usage stream stays intact.
      if (frame.method === "_omp/subagent/update") unexpected.push("Unnegotiated child activity");
      if (frame.method === "session/update") updates.push(frame.params.update);
      if (frame.method && frame.id !== undefined) {
        send({ id: frame.id, error: { code: -32601, message: "Unexpected client request" } });
        return;
      }
      const request = pending.get(frame.id);
      if (request === undefined) return;
      pending.delete(frame.id);
      if (frame.error) request.reject(new Error(JSON.stringify(frame.error)));
      else request.resolve(frame.result);
    });

    const init = await rpc("initialize", { protocolVersion: 1, clientCapabilities: {} });
    assert.equal(init.agentInfo.version, "19.2.1");
    assert.deepEqual(init._meta?.ompPromptUsage, { version: 1, scope: "main_agent" });
    const args = { cwd: workspace, mcpServers: [] };
    const { sessionId } = await rpc("session/new", args);
    const prompt = (text) => rpc("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    await rpc("session/set_config_option", { sessionId, configId: "model", value: "fixture/parent" });
    await rpc("session/set_config_option", { sessionId, configId: "thinking", value: "off" });
    const result = await prompt("Exercise the fixture task");
    assert.deepEqual(unexpected, []);
    assert.deepEqual(calls, ["parent", "child", "parent"]);
    assert.equal(result.stopReason, "end_turn");
    assert.deepEqual(result.usage, {
      inputTokens: 1001, outputTokens: 83, totalTokens: 1252, cachedReadTokens: 168,
    });
    assert.deepEqual(result._meta?.ompPromptUsage, {
      scope: "main_agent",
      usage: { inputTokens: 268, outputTokens: 24, totalTokens: 292, cachedReadTokens: 51, cachedWriteTokens: 0 },
    });
    const taskResult = updates.find((update) =>
      update.sessionUpdate === "tool_call_update" &&
      update.toolCallId === task.id &&
      update.status === "completed"
    );
    assert.equal(taskResult?.rawOutput?.details?.usage?.totalTokens, 960);
    assert.equal(taskResult?.rawOutput?.details?.results?.[0]?.usage?.totalTokens, 960);

    await rpc("session/close", { sessionId });
    await rpc("session/resume", { ...args, sessionId });
    const resumed = await prompt("Fixture after resume");
    assert.deepEqual(resumed._meta?.ompPromptUsage, {
      scope: "main_agent",
      usage: { inputTokens: 92, outputTokens: 6, totalTokens: 98, cachedReadTokens: 9, cachedWriteTokens: 0 },
    });

    const retry = await prompt("Fixture retry");
    assert.equal(retry.stopReason, "end_turn");
    assert.deepEqual(retry._meta?.ompPromptUsage, {
      scope: "main_agent",
      usage: { inputTokens: 81, outputTokens: 5, totalTokens: 86, cachedReadTokens: 8, cachedWriteTokens: 0 },
    });
    const missing = await prompt("Fixture provider with no usage");
    assert.equal(missing.stopReason, "end_turn");
    assert.equal(missing._meta?.ompPromptUsage, undefined);

    const running = prompt("Fixture cancel after a model response");
    await Promise.race([
      heldRequest.promise,
      running.then(() => { throw new Error("Prompt settled before fixture cancellation"); }),
    ]);
    send({ method: "session/cancel", params: { sessionId } });
    const cancelled = await running;
    assert.equal(cancelled.stopReason, "cancelled");
    assert.deepEqual(cancelled._meta?.ompPromptUsage, {
      scope: "main_agent",
      usage: { inputTokens: 97, outputTokens: 13, totalTokens: 110, cachedReadTokens: 12, cachedWriteTokens: 0 },
    });
    const afterCancel = await prompt("Fixture prompt after cancel cleanup");
    assert.deepEqual(afterCancel._meta?.ompPromptUsage, {
      scope: "main_agent",
      usage: { inputTokens: 79, outputTokens: 4, totalTokens: 83, cachedReadTokens: 6, cachedWriteTokens: 0 },
    });
    assert.deepEqual(calls, script.map(({ model }) => model));
    await rpc("session/close", { sessionId });
    assert.deepEqual(unexpected, []);
  } finally {
    if (child) {
      child.stdin.end();
      await Promise.race([exited, delay(2000, undefined, { ref: false })]);
      if (child.exitCode === null) {
        child.kill();
        await exited;
      }
    }
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
