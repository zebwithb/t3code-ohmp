import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const binary = resolve(process.argv[2] || assert.fail("Pass the rebuilt omp.exe"));
const capability = "omp.nativeSubagents";
const marker = "PRIVATE_fixture_assignment_71";
const leafFinal = "Public leaf result.";
const workerFinal = "Public worker result: 3/4 checks passed.";
const stop = "_omp/subagent/cancel";
const settings = { version: 1 };

function tool(name, args, id) {
  return { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
}
function respond(res, model, delta) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const [d, finish] of [[{ role: "assistant", ...delta }, null], [{}, delta.tool_calls ? "tool_calls" : "stop"]]) {
    res.write(`data: ${JSON.stringify({ id: "fixture", model, created: 1, object: "chat.completion.chunk", choices: [{ index: 0, delta: d, finish_reason: finish }] })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
}
function bounded(promise, label, ms = 20000) {
  const controller = new AbortController();
  return Promise.race([promise, delay(ms, null, { ref: false, signal: controller.signal }).then(() => {
    throw new Error(`${label} timed out`);
  })]).finally(() => controller.abort());
}

test("nested native eval/task children stay scoped across independent ACP roots", { timeout: 60000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), "ohmp-native-ancestry-"));
  const work = join(home, "work"), agent = join(home, "agent");
  const bothStarted = Promise.withResolvers(), bothFinished = Promise.withResolvers();
  const failureReported = Promise.withResolvers();
  const calls = [], wire = [], unexpected = [];
  const leafCalled = Promise.withResolvers(), releaseLeaf = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, "/v1/chat/completions");
      const chunks = [];
      for await (const buf of req) chunks.push(buf);
      const { model, tools, messages } = JSON.parse(Buffer.concat(chunks).toString());
      if (!tools?.length && messages.length === 1 && messages[0].role === "user") return respond(res, model, { content: "ready" });
      const number = calls.filter(m => m === model).length;
      calls.push(model);
      if (model === "parent" && number === 0) return respond(res, model, tool("eval", {
        language: "js", code: `const h = await agent("${marker}", {label:"Outer",agent:"task"}); return await h.wait();`, title: "Start native worker",
      }, "outer-eval"));
      if (model === "worker" && number === 0) return respond(res, model, tool("task", {
        context: marker, tasks: [{ name: "Inner", agent: "scout", task: marker, solutionSpace: "one fixture" }],
      }, "inner-task"));
      if (model === "leaf" && number === 0) return respond(res, model, tool("read", { path: "agent://FixtureMissingPeer71" }, "private-peer-read"));
      if (model === "leaf" && number === 1) {
        leafCalled.resolve();
        await releaseLeaf.promise;
        return respond(res, model, { content: leafFinal });
      }
      if (model === "worker" && number === 1) return respond(res, model, { content: workerFinal });
      if (model === "parent" && number === 1) return respond(res, model, { content: "Public parent result." });
      if (model === "parent" && number === 2) return respond(res, model, tool("task", {
        context: marker, tasks: [{ name: "Outer", agent: "task", task: marker, solutionSpace: "one fixture" }],
      }, "new-outer"));
      if (model === "worker" && number === 2) {
        res.writeHead(400, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: { type: "invalid_request_error", message: marker } }));
      }
      if (model === "parent" && number === 3) return respond(res, model, { content: "The worker failed." });
      throw new Error(`Unexpected model request ${model}:${number}`);
    } catch (e) { unexpected.push(e.message); if (!res.headersSent) res.writeHead(400); res.end(); }
  });
  let proc, exited;
  try {
    await Promise.all([mkdir(work), mkdir(agent)]);
    await new Promise(done => server.listen(0, "127.0.0.1", done));
    await writeFile(join(agent, "models.yml"), JSON.stringify({ providers: { fixture: {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", auth: "none",
      models: ["parent", "worker", "leaf"].map(id => ({ id, name: id, contextWindow: 32768, maxTokens: 4096 })),
    } } }));
    await writeFile(join(agent, "config.yml"), JSON.stringify({ async: { enabled: false }, eval: { js: true, py: false, autoProvision: false },
      retry: { enabled: false }, defaultThinkingLevel: "off", task: { maxRecursionDepth: 3, agentModelOverrides: { task: "fixture/worker:off", scout: "fixture/leaf:off" } } }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(path|pathext|systemroot|systemdrive|windir|comspec|ld_library_path)$/i.test(k)));
    proc = spawn(binary, ["acp", "--no-extensions"], { cwd: work, windowsHide: true, env: { ...env, HOME: home, USERPROFILE: home,
      APPDATA: home, LOCALAPPDATA: home, TMP: home, TEMP: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home,
      PI_CODING_AGENT_DIR: agent, NO_PROXY: "127.0.0.1", HTTPS_PROXY: "http://127.0.0.1:1", HTTP_PROXY: "http://127.0.0.1:1", DO_NOT_TRACK: "1" } });
    const pending = new Map(); let serial = 0, diagnostic = "";
    proc.stderr.on("data", b => { diagnostic = (diagnostic + b).slice(-1500); });
    proc.stdin.on("error", () => {});
    exited = new Promise(resolveExit => proc.once("close", code => {
      for (const item of pending.values()) item.reject(new Error(`ACP exited ${code}: ${diagnostic}`));
      resolveExit(code);
    }));
    const send = frame => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
    const rpc = (method, params) => {
      const id = ++serial, item = Promise.withResolvers(); pending.set(id, item); send({ id, method, params });
      return bounded(item.promise, method).finally(() => pending.delete(id));
    };
    createInterface({ input: proc.stdout }).on("line", line => {
      const f = JSON.parse(line);
      if (f.method === "_omp/subagent/update") {
        wire.push(f.params);
        if (wire.filter(e => e.kind === "started").length === 2) bothStarted.resolve();
        if (wire.filter(e => e.kind === "finished").length === 2) bothFinished.resolve();
        if (f.params.kind === "finished" && f.params.status === "failed") failureReported.resolve(f.params);
        return;
      }
      if (f.method && f.id !== undefined) return send({ id: f.id, error: { code: -32601, message: "Unsupported fixture client request" } });
      if (!f.method) { const item = pending.get(f.id); if (item) f.error ? item.reject(new Error(JSON.stringify(f.error))) : item.resolve(f.result); }
    });
    const init = await rpc("initialize", { protocolVersion: 1, clientCapabilities: { _meta: { [capability]: settings } } });
    assert.deepEqual(init.agentCapabilities?._meta?.[capability], settings);
    const session = () => rpc("session/new", { cwd: work, mcpServers: [] });
    const { sessionId: root } = await session(), { sessionId: other } = await session();
    await rpc("session/set_config_option", { sessionId: root, configId: "model", value: "fixture/parent" });
    const turn = rpc("session/prompt", { sessionId: root, prompt: [{ type: "text", text: "Run nested native children." }] });
    await bounded(Promise.race([Promise.all([leafCalled.promise, bothStarted.promise]), turn.then(() => assert.fail(`Parent finished before leaf execution: ${JSON.stringify({ calls, wire, unexpected })}`))]), "nested leaf");
    const started = wire.filter(e => e.kind === "started");
    assert.equal(started.length, 2, JSON.stringify(wire));
    const [outer, inner] = started;
    assert.deepEqual([outer.title, inner.title], ["Outer", "Inner"], "Names, not two indistinguishable task cards");
    assert.deepEqual([outer.model, inner.model], ["fixture/worker", "fixture/leaf"], "Child cards must name the models that actually received these requests");
    assert.equal(outer.parentSessionId, root); assert.equal(inner.parentSessionId, outer.childSessionId);
    assert.notEqual(outer.childSessionId, inner.childSessionId);
    for (const child of started) assert.match(child.childSessionId, /^omp:child:[\da-f-]{36}$/i);
    const cancel = (sessionId, childSessionId) => rpc(stop, { version: 1, sessionId, childSessionId });
    assert.deepEqual(await cancel(other, inner.childSessionId), { accepted: false });
    assert.deepEqual(await cancel(root, `omp:child:${crypto.randomUUID()}`), { accepted: false });
    releaseLeaf.resolve(); assert.equal((await turn).stopReason, "end_turn");
    await bounded(bothFinished.promise, "both terminal notifications");
    assert.deepEqual(unexpected, []); assert.deepEqual(calls, ["parent", "worker", "leaf", "leaf", "worker", "parent"]);
    assert(!wire.some(e => e.childSessionId === inner.childSessionId && e.kind === "activity" && e.label === "read"), "Private peer read appeared as user-facing work");
    for (const [child, result] of [[inner, leafFinal], [outer, workerFinal]]) {
      const finished = wire.filter(e => e.kind === "finished" && e.childSessionId === child.childSessionId);
      assert.equal(finished.length, 1); assert.equal(finished[0].status, "completed"); assert.equal(finished[0].result, result);
      assert.deepEqual(await cancel(root, child.childSessionId), { accepted: false });
    }
    const second = await rpc("session/prompt", { sessionId: root, prompt: [{ type: "text", text: "Run the failure fixture." }] });
    assert.equal(second.stopReason, "end_turn");
    const failed = await bounded(failureReported.promise, "failed native child");
    assert.equal(failed.parentSessionId, root); assert(!started.some(e => e.childSessionId === failed.childSessionId));
    assert.equal(wire.filter(e => e.kind === "started" && e.childSessionId === failed.childSessionId).length, 1);
    assert.deepEqual(calls.slice(6), ["parent", "worker", "parent"]); assert.deepEqual(unexpected, []);
    assert(wire.every(e => e.sessionId === root)); assert(!JSON.stringify(wire).includes(marker));
    await rpc("session/close", { sessionId: root }); await rpc("session/close", { sessionId: other });
  } finally {
    releaseLeaf.resolve();
    if (proc) { proc.stdin.end(); await Promise.race([exited, delay(1000, null, { ref: false })]); if (proc.exitCode === null && proc.signalCode === null) { proc.kill(); await exited; } }
    server.closeAllConnections(); await new Promise(done => server.close(done));
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});
