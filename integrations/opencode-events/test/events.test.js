import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { activate, encodeEvent, encodeHealthSnapshot, encodeToolHook, validateConfig } from "../index.js";

const seenKey = Symbol.for("ai-observatory.structural-events.seen.v1");
const base = { id: "evt_synthetic", created: 1795100000000, type: "session.execution.succeeded",
  data: { sessionID: "ses_synthetic", error: { message: "SYNTHETIC_SECRET" }, text: "SYNTHETIC_SECRET" },
  location: { directory: "/synthetic/project" } };

function context(directory = "/synthetic/project") {
  const queue = [];
  const hooks = new Map();
  let wake = () => {};
  return {
    ctx: {
      location: { directory },
      app: { version: "v2.2.5" },
      session: { get: async () => ({ location: { directory } }) },
      tool: { async hook(name, callback) {
        hooks.set(name, callback);
        return { dispose: async () => hooks.delete(name) };
      } },
      event: { async *subscribe({ signal }) {
        signal.addEventListener("abort", () => wake(), { once: true });
        while (!signal.aborted) {
          if (!queue.length) await new Promise((resolve) => { wake = resolve; });
          while (queue.length) yield queue.shift();
        }
      } },
    },
    push(event) { queue.push(event); wake(); },
    hooks,
  };
}

const toolHook = {
  sessionID: "ses_synthetic",
  messageID: "msg_synthetic",
  id: "call_synthetic",
  tool: "SYNTHETIC_TOOL_NAME",
  agent: "SYNTHETIC_AGENT",
  input: { marker: "SYNTHETIC_SECRET" },
};

function hookSpan(encoded) {
  return encoded.payload.resourceSpans[0].scopeSpans[0].spans[0];
}

function spanAttributes(span) {
  return Object.fromEntries(span.attributes.map((item) => [item.key, item.value.stringValue]));
}

async function until(predicate) {
  for (let count = 0; count < 200; count++) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail("Synthetic event was not exported in time");
}

test("only allowed structural fields survive encoding", () => {
  const payload = encodeEvent(base);
  assert.ok(payload);
  assert.doesNotMatch(JSON.stringify(payload), /SYNTHETIC_SECRET/);
  const span = payload.resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(span.name, "aiobs.execution.succeeded");
  assert.equal(span.traceId.length, 32);
  assert.equal(span.spanId.length, 16);
  assert.deepEqual(encodeEvent(base), payload);
  assert.equal(encodeEvent({ ...base, type: "session.text.ended" }), null);
  assert.equal(encodeEvent({ ...base, id: "invalid/id" }), null);
  assert.equal(encodeEvent({ ...base, data: { sessionID: "invalid/id" } }), null);
  const compact = encodeEvent({ ...base, type: "session.compaction.ended", data: { ...base.data, reason: "auto",
    tokens: { input: 12, output: 3, reasoning: -1, cache: { read: 4, write: "SYNTHETIC_SECRET" } } } });
  assert.equal(compact.resourceSpans[0].scopeSpans[0].spans[0].name, "aiobs.compaction.ended.auto");
  const attrs = compact.resourceSpans[0].scopeSpans[0].spans[0].attributes;
  const usage = JSON.parse(attrs.find((item) => item.key === "langfuse.observation.usage_details").value.stringValue);
  assert.deepEqual(usage, { input: 12, output: 3, cache_read: 4 });
  assert.doesNotMatch(JSON.stringify(compact), /SYNTHETIC_SECRET/);
  const absent = encodeEvent({ ...base, type: "session.compaction.failed", data: { ...base.data, tokens: { input: NaN, output: 1.5, reasoning: -1 } } });
  assert.equal(absent.resourceSpans[0].scopeSpans[0].spans[0].attributes.some((item) => item.key === "langfuse.observation.usage_details"), false);
  const execution = encodeEvent({ ...base, data: { ...base.data, tokens: { input: 100 } } });
  assert.equal(execution.resourceSpans[0].scopeSpans[0].spans[0].attributes.some((item) => item.key === "langfuse.observation.usage_details"), false);
});

test("tool hooks preserve typed envelope and attempt identities without inferring results", () => {
  const options = {
    key: "sk-lf-synthetic",
    location: { directory: "/synthetic/project", workspaceID: "wsp_synthetic" },
    sourceVersion: "v2.2.5",
    observedAt: 1795100000000,
  };
  const before = encodeToolHook("before", toolHook, options);
  const completed = encodeToolHook("after", {
    ...toolHook,
    status: "completed",
    result: { output: "SYNTHETIC_SECRET" },
  }, options);
  assert.ok(before);
  assert.ok(completed);
  assert.equal(JSON.stringify(encodeToolHook("before", toolHook, options)), JSON.stringify(before));

  const start = hookSpan(before);
  const finish = hookSpan(completed);
  const startAttributes = spanAttributes(start);
  const finishAttributes = spanAttributes(finish);
  assert.equal(start.name, "aiobs.tool.attempt.before");
  assert.equal(finish.name, "aiobs.tool.attempt.after");
  assert.equal(start.traceId, finish.traceId);
  assert.notEqual(start.spanId, finish.spanId);
  assert.equal(startAttributes["aiobs.operation.envelope_id"], finishAttributes["aiobs.operation.envelope_id"]);
  assert.equal(startAttributes["aiobs.operation.attempt_id"], finishAttributes["aiobs.operation.attempt_id"]);
  assert.equal(startAttributes["aiobs.operation.execution_state"], "queued");
  assert.equal(finishAttributes["aiobs.operation.execution_state"], "terminal");
  assert.equal(startAttributes["aiobs.operation.result"], "unknown");
  assert.equal(startAttributes["aiobs.operation.result_reason"], "attempt_not_terminal");
  assert.equal(finishAttributes["aiobs.operation.result"], "unknown");
  assert.equal(finishAttributes["aiobs.operation.result_reason"], "tool_specific_result_contract_missing");
  assert.equal(finishAttributes["aiobs.operation.source_status"], "completed");
  assert.equal(startAttributes["aiobs.operation.admission_id.availability"], "unavailable");
  assert.equal(finishAttributes["aiobs.operation.admission_id.availability"], "unavailable");
  assert.equal(startAttributes["aiobs.operation.terminal_event_id.availability"], "unavailable");
  assert.equal(finishAttributes["aiobs.operation.terminal_event_id"], finishAttributes["aiobs.operation.event_id"]);
  assert.equal(finishAttributes["aiobs.operation.logical_id.availability"], "unavailable");
  assert.equal(finishAttributes["aiobs.operation.parent_attempt_id.availability"], "unavailable");
  assert.equal(finishAttributes["aiobs.source.namespace"], "opencode.v2.2.5.tool.execute");

  const failed = encodeToolHook("after", {
    ...toolHook,
    status: "error",
    error: { message: "SYNTHETIC_PRIVATE_ERROR" },
  }, options);
  const unknown = encodeToolHook("after", { ...toolHook, status: "future-status" }, options);
  const missing = encodeToolHook("after", toolHook, options);
  assert.equal(spanAttributes(hookSpan(failed))["aiobs.operation.source_status"], "error");
  assert.equal(spanAttributes(hookSpan(failed))["aiobs.operation.result"], "unknown");
  assert.equal(spanAttributes(hookSpan(failed))["aiobs.operation.source_status.availability"], "reported");
  assert.equal(spanAttributes(hookSpan(unknown))["aiobs.operation.source_status"], "unknown");
  assert.equal(spanAttributes(hookSpan(unknown))["aiobs.operation.source_status.availability"], "unknown");
  assert.equal(spanAttributes(hookSpan(missing))["aiobs.operation.source_status.availability"], "missing");
  assert.equal("aiobs.operation.source_status" in spanAttributes(hookSpan(missing)), false);
  for (const encoded of [before, completed, failed, unknown, missing]) {
    const serialized = JSON.stringify(encoded.payload);
    assert.doesNotMatch(serialized, /SYNTHETIC_SECRET|SYNTHETIC_PRIVATE_ERROR|SYNTHETIC_TOOL_NAME|SYNTHETIC_AGENT/);
    assert.doesNotMatch(serialized, /ses_synthetic|msg_synthetic|call_synthetic|\/synthetic\/project|sk-lf-synthetic/);
  }

  const secondCall = encodeToolHook("before", { ...toolHook, id: "call_second" }, options);
  assert.equal(hookSpan(secondCall).traceId, start.traceId);
  assert.notEqual(
    spanAttributes(hookSpan(secondCall))["aiobs.operation.attempt_id"],
    startAttributes["aiobs.operation.attempt_id"],
  );
  assert.equal(spanAttributes(hookSpan(secondCall))["aiobs.operation.parent_attempt_id.availability"], "unavailable");

  const otherLocation = encodeToolHook("before", toolHook, {
    ...options,
    location: { directory: "/synthetic/other", workspaceID: "wsp_synthetic" },
  });
  assert.notEqual(hookSpan(otherLocation).traceId, start.traceId);
  assert.notEqual(
    spanAttributes(hookSpan(otherLocation))["aiobs.operation.attempt_id"],
    startAttributes["aiobs.operation.attempt_id"],
  );
  assert.equal(encodeToolHook("before", { ...toolHook, id: "invalid/id" }, options), null);
  assert.equal(encodeToolHook("after", { ...toolHook, messageID: undefined }, options), null);
  assert.equal(encodeToolHook("after", toolHook, { ...options, key: "" }), null);
  assert.equal(encodeToolHook("after", toolHook, { ...options, observedAt: 0 }), null);
});

test("producer health snapshots contain only epoch-scoped scalar counters", () => {
  const payload = encodeHealthSnapshot({
    epoch: "a".repeat(32), sequence: 4, connection_state: "active",
    queue_depth: 3, queue_capacity: 128, queue_admitted: 12, queue_dropped: 1,
    unique_emitted: 9, export_succeeded: 8, export_failed: 1, unflushed: 3,
    export_attempts: 9, rejection_count_covered_requests: 8,
    rejection_count_pending_requests: 0,
    export_duration_count: 3, export_duration_sum_us: 5000, export_duration_max_us: 4000,
    export_duration_lt_10_ms: 1, export_duration_10_to_lt_50_ms: 2,
    export_duration_50_to_lt_100_ms: 0, export_duration_100_to_lt_500_ms: 0,
    export_duration_500_to_lt_1000_ms: 0, export_duration_ge_1000_ms: 0,
    rejected_spans: 2, rejection_count_unavailable: 1, shutdown_flush_failures: 0,
    last_heartbeat_ms: 1795100000000, last_export_success_ms: null,
    disconnect_started_ms: null, last_disconnect_started_ms: 1795100000000,
    last_disconnect_ended_ms: 1795100000010,
  }, { key: "sk-lf-synthetic", observedAt: 1795100000100 });
  assert.ok(payload);
  const span = payload.resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(span.name, "aiobs.producer.health");
  const attrs = spanAttributes(span);
  assert.equal(attrs["aiobs.producer.epoch"], "a".repeat(32));
  assert.equal(attrs["aiobs.producer.queue_capacity"], "128");
  assert.equal(attrs["aiobs.producer.export_duration_count"], "3");
  assert.equal(attrs["aiobs.producer.export_duration_sum_us"], "5000");
  assert.equal(attrs["aiobs.producer.rejected_spans"], "2");
  assert.equal(attrs["aiobs.producer.rejection_count_unavailable"], "1");
  assert.equal(attrs["aiobs.producer.last_disconnect_ended_ms"], "1795100000010");
  assert.equal(attrs["aiobs.producer.last_export_success_ms.availability"], "unavailable");
  const serialized = JSON.stringify(payload);
  assert.doesNotMatch(serialized, /SYNTHETIC_SECRET|ses_synthetic|msg_synthetic|call_synthetic|\/synthetic\/project/);
  assert.equal(encodeHealthSnapshot({ epoch: "bad/id" }, { key: "key" }), null);
  assert.equal(encodeHealthSnapshot({
    epoch: "a".repeat(32), sequence: 4, connection_state: "active",
    queue_depth: 0, queue_capacity: 128, queue_admitted: 0, queue_dropped: 0,
    unique_emitted: 0, export_succeeded: 0, export_failed: 0, unflushed: 0,
    export_attempts: 0, rejection_count_covered_requests: 0,
    rejection_count_pending_requests: 0,
    export_duration_count: 0, export_duration_sum_us: 0, export_duration_max_us: 0,
    export_duration_lt_10_ms: -1, export_duration_10_to_lt_50_ms: 0,
    export_duration_50_to_lt_100_ms: 0, export_duration_100_to_lt_500_ms: 0,
    export_duration_500_to_lt_1000_ms: 0, export_duration_ge_1000_ms: 0,
    rejected_spans: 0, rejection_count_unavailable: 0, shutdown_flush_failures: 0,
    last_heartbeat_ms: null, last_export_success_ms: null,
    disconnect_started_ms: null, last_disconnect_started_ms: null,
    last_disconnect_ended_ms: null,
  }, { key: "key" }), null);
});

test("idle producers heartbeat outside structural counters", async (t) => {
  delete globalThis[seenKey];
  const snapshots = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const spans = JSON.parse(Buffer.concat(chunks).toString()).resourceSpans
        .flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans));
      snapshots.push(...spans.filter((span) => span.name === "aiobs.producer.health"));
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const config = { publicKey: "pk-lf-synthetic", secretKey: "sk-lf-synthetic", baseUrl: `http://127.0.0.1:${server.address().port}` };
  const state = context();
  const stop = await activate(state.ctx, { readConfig: async () => config, healthHeartbeatMs: 10 });
  await until(() => snapshots.length >= 2);
  const [first, second] = snapshots.map(spanAttributes);
  assert.notEqual(first["aiobs.producer.epoch"], "");
  assert.equal(first["aiobs.producer.queue_admitted"], "0");
  assert.equal(first["aiobs.producer.unique_emitted"], "0");
  assert.equal(first["aiobs.producer.export_attempts"], "0");
  assert.equal(first["aiobs.producer.export_duration_count"], "0");
  assert.equal(first["aiobs.producer.rejected_spans"], "0");
  assert.equal(first["aiobs.producer.rejection_count_pending_requests"], "0");
  assert.equal(second["aiobs.producer.epoch"], first["aiobs.producer.epoch"]);
  await stop();
  await until(() => snapshots.some((span) => spanAttributes(span)["aiobs.producer.connection_state"] === "stopped"));
});

test("producer export snapshots measure structural requests and separate rejection coverage", async (t) => {
  delete globalThis[seenKey];
  const healthSnapshots = [];
  let structuralRequests = 0;
  const outcomes = [
    { status: 200, body: { partialSuccess: { rejectedSpans: 1 } }, delayMs: 300 },
    { status: 200, body: {} },
    { status: 202, body: {} },
    { status: 200, body: { partialSuccess: { rejectedSpans: "0", errorMessage: "SYNTHETIC_PRIVATE_RESPONSE" } } },
    { status: 503, body: { error: "SYNTHETIC_PRIVATE_ERROR" } },
    { status: 200, body: { partialSuccess: {} } },
    { status: 200, body: { partialSuccess: { rejectedSpans: 2 } } },
    { status: 200, rawBody: "not-json" },
    { status: 200, body: { error: "SYNTHETIC_UNKNOWN_RESPONSE" } },
    { status: 200, body: { partialSuccess: { rejectedSpans: "0", errorMessage: 123 } } },
  ];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const spans = JSON.parse(Buffer.concat(chunks).toString()).resourceSpans
        .flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans));
      const health = spans.find((span) => span.name === "aiobs.producer.health");
      if (health) {
        healthSnapshots.push(health);
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end("{}");
        return;
      }
      const outcome = outcomes[structuralRequests++];
      const respond = () => {
        response.writeHead(outcome.status, { "Content-Type": "application/json" });
        response.end(outcome.rawBody ?? JSON.stringify(outcome.body));
      };
      if (outcome.delayMs) setTimeout(respond, outcome.delayMs);
      else respond();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const config = { publicKey: "pk-lf-synthetic", secretKey: "sk-lf-synthetic", baseUrl: `http://127.0.0.1:${server.address().port}` };
  const state = context();
  const stop = await activate(state.ctx, { readConfig: async () => config, healthHeartbeatMs: 60_000 });
  for (let index = 0; index < outcomes.length; index++) {
    state.push({ ...base, id: `evt_export_${index}` });
  }
  await until(() => structuralRequests === outcomes.length);
  await until(() => healthSnapshots.some((span) =>
    spanAttributes(span)["aiobs.producer.rejection_count_pending_requests"] === "1"));
  await until(() => healthSnapshots.some((span) => spanAttributes(span)["aiobs.producer.unique_emitted"] === String(outcomes.length)));
  await stop();

  const final = healthSnapshots.findLast((span) =>
    spanAttributes(span)["aiobs.producer.connection_state"] === "stopped");
  assert.ok(final);
  const attrs = spanAttributes(final);
  assert.equal(attrs["aiobs.producer.export_attempts"], "10");
  assert.equal(attrs["aiobs.producer.export_duration_count"], "10");
  assert.ok(Number(attrs["aiobs.producer.export_duration_sum_us"]) > 0);
  assert.ok(Number(attrs["aiobs.producer.export_duration_max_us"]) > 0);
  const bucketCount = [
    "export_duration_lt_10_ms",
    "export_duration_10_to_lt_50_ms",
    "export_duration_50_to_lt_100_ms",
    "export_duration_100_to_lt_500_ms",
    "export_duration_500_to_lt_1000_ms",
    "export_duration_ge_1000_ms",
  ].reduce((sum, field) => sum + Number(attrs[`aiobs.producer.${field}`]), 0);
  assert.equal(bucketCount, 10);
  assert.equal(attrs["aiobs.producer.rejected_spans"], "1");
  assert.equal(attrs["aiobs.producer.rejection_count_covered_requests"], "3");
  assert.equal(attrs["aiobs.producer.rejection_count_unavailable"], "7");
  assert.equal(attrs["aiobs.producer.rejection_count_pending_requests"], "0");
  assert.equal(attrs["aiobs.producer.export_succeeded"], "2");
  assert.equal(attrs["aiobs.producer.export_failed"], "8");
  assert.equal(attrs["aiobs.producer.shutdown_flush_failures"], "0");
  assert.doesNotMatch(
    JSON.stringify(healthSnapshots),
    /SYNTHETIC_PRIVATE_ERROR|SYNTHETIC_PRIVATE_RESPONSE|SYNTHETIC_UNKNOWN_RESPONSE|SYNTHETIC_SECRET/,
  );
});

test("a failed structural export during shutdown records one flush failure", async (t) => {
  delete globalThis[seenKey];
  const healthSnapshots = [];
  let structuralResponse;
  let structuralRequestReady;
  let structuralRequests = 0;
  const receivedStructuralRequest = new Promise((resolve) => { structuralRequestReady = resolve; });
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const spans = JSON.parse(Buffer.concat(chunks).toString()).resourceSpans
        .flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans));
      if (spans.some((span) => span.name === "aiobs.producer.health")) {
        healthSnapshots.push(...spans.filter((span) => span.name === "aiobs.producer.health"));
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end("{}");
        return;
      }
      structuralRequests++;
      if (structuralRequests === 1) {
        structuralResponse = response;
        structuralRequestReady();
      } else {
        response.writeHead(503, { "Content-Type": "application/json" });
        response.end('{"error":"SYNTHETIC_PRIVATE_ERROR"}');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const config = { publicKey: "pk-lf-synthetic", secretKey: "sk-lf-synthetic", baseUrl: `http://127.0.0.1:${server.address().port}` };
  const state = context();
  const stop = await activate(state.ctx, { readConfig: async () => config, healthHeartbeatMs: 60_000 });
  state.push({ ...base, id: "evt_shutdown_export" });
  state.push({ ...base, id: "evt_shutdown_export_second" });
  await receivedStructuralRequest;
  const stopping = stop();
  await Promise.resolve();
  structuralResponse.writeHead(503, { "Content-Type": "application/json" });
  structuralResponse.end('{"error":"SYNTHETIC_PRIVATE_ERROR"}');
  await stopping;

  const final = healthSnapshots.findLast((span) =>
    spanAttributes(span)["aiobs.producer.connection_state"] === "stopped");
  assert.ok(final);
  const attrs = spanAttributes(final);
  assert.equal(attrs["aiobs.producer.export_attempts"], "2");
  assert.equal(attrs["aiobs.producer.export_duration_count"], "2");
  assert.equal(attrs["aiobs.producer.rejection_count_unavailable"], "2");
  assert.equal(attrs["aiobs.producer.rejection_count_pending_requests"], "0");
  assert.equal(attrs["aiobs.producer.export_failed"], "2");
  assert.equal(attrs["aiobs.producer.shutdown_flush_failures"], "1");
  assert.doesNotMatch(
    JSON.stringify(healthSnapshots),
    /SYNTHETIC_PRIVATE_ERROR|SYNTHETIC_SECRET/,
  );
});

test("private destinations require exact loopback or HTTPS tailnet origin", () => {
  const c = { publicKey: "pk-lf-synthetic", secretKey: "sk-lf-synthetic", baseUrl: "http://127.0.0.1:3001" };
  assert.equal(validateConfig(c), true);
  for (const baseUrl of ["http://localhost:3001", "https://example.com:443", "http://127.0.0.1:3001/path", "http://a@127.0.0.1:3001"]) {
    assert.equal(validateConfig({ ...c, baseUrl }), false);
  }
});

test("permission asks and replies share only an opaque session-scoped trace", () => {
  const asked = { ...base, id: "evt_permission_ask", type: "permission.asked",
    data: { sessionID: "ses_synthetic", id: "per_synthetic", action: "SYNTHETIC_SECRET",
      resources: ["SYNTHETIC_SECRET"], message: "SYNTHETIC_SECRET", metadata: { text: "SYNTHETIC_SECRET" } } };
  const replied = { ...base, id: "evt_permission_reply", type: "permission.replied",
    data: { sessionID: "ses_synthetic", requestID: "per_synthetic", reply: "once", feedback: "SYNTHETIC_SECRET" } };
  const first = encodeEvent(asked);
  const second = encodeEvent(replied);
  const a = first.resourceSpans[0].scopeSpans[0].spans[0];
  const b = second.resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(a.name, "aiobs.permission.asked");
  assert.equal(b.name, "aiobs.permission.replied.once");
  assert.equal(a.traceId, b.traceId);
  assert.notEqual(a.spanId, b.spanId);
  assert.doesNotMatch(JSON.stringify([first, second]), /SYNTHETIC_SECRET|per_synthetic/);
  assert.notEqual(encodeEvent({ ...asked, data: { ...asked.data, sessionID: "ses_other" } }).resourceSpans[0].scopeSpans[0].spans[0].traceId, a.traceId);
  assert.equal(encodeEvent({ ...asked, data: { ...asked.data, id: "invalid/path" } }), null);
  assert.equal(encodeEvent({ ...replied, data: { ...replied.data, requestID: undefined } }), null);
  assert.equal(encodeEvent({ ...replied, data: { ...replied.data, reply: "SYNTHETIC_SECRET" } }).resourceSpans[0].scopeSpans[0].spans[0].name, "aiobs.permission.replied.unknown");
});

test("event subscription filters location and deduplicates across plugin instances", async (t) => {
  delete globalThis[seenKey];
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => { requests.push({ headers: request.headers, body: Buffer.concat(chunks).toString() }); response.writeHead(200, { "Content-Type": "application/json" }); response.end("{}"); });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const config = { publicKey: "pk-lf-synthetic", secretKey: "sk-lf-synthetic", baseUrl: `http://127.0.0.1:${server.address().port}` };
  const first = context();
  const second = context();
  const firstStop = await activate(first.ctx, { readConfig: async () => config });
  const secondStop = await activate(second.ctx, { readConfig: async () => config });
  first.push({ ...base, id: "evt_wrong_location", location: { directory: "/other" } });
  first.push(base);
  second.push(base);
  await Promise.all([
    first.hooks.get("execute.before")(toolHook),
    first.hooks.get("execute.after")({ ...toolHook, status: "completed" }),
    second.hooks.get("execute.before")(toolHook),
    second.hooks.get("execute.after")({ ...toolHook, status: "completed" }),
  ]);
  await until(() => requests.length === 3);
  await delay(100);
  assert.equal(requests.length, 3);
  const spans = requests.flatMap((request) => JSON.parse(request.body).resourceSpans
    .flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans)));
  const toolSpans = spans.filter((span) => span.name.startsWith("aiobs.tool.attempt."));
  assert.deepEqual(toolSpans.map((span) => span.name).sort(), ["aiobs.tool.attempt.after", "aiobs.tool.attempt.before"]);
  assert.equal(spanAttributes(toolSpans[0])["aiobs.operation.attempt_id"],
    spanAttributes(toolSpans[1])["aiobs.operation.attempt_id"]);
  assert.ok(requests.every((request) => !/SYNTHETIC_SECRET|evt_wrong_location/.test(request.body)));
  assert.doesNotMatch(JSON.stringify(toolSpans), /ses_synthetic|msg_synthetic|call_synthetic|SYNTHETIC_TOOL_NAME/);
  assert.ok(requests.every((request) => /^Basic /.test(request.headers.authorization)));
  await firstStop();
  await secondStop();
  assert.equal(first.hooks.size, 0);
  assert.equal(second.hooks.size, 0);
});

test("tool hook terminal identities survive async completion order and location collisions", async (t) => {
  delete globalThis[seenKey];
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const config = { publicKey: "pk-lf-synthetic", secretKey: "sk-lf-synthetic", baseUrl: `http://127.0.0.1:${server.address().port}` };
  const first = context("/synthetic/location-a");
  const second = context("/synthetic/location-b");
  const firstStop = await activate(first.ctx, { readConfig: async () => config });
  const secondStop = await activate(second.ctx, { readConfig: async () => config });
  await Promise.all([
    first.hooks.get("execute.before")(toolHook),
    second.hooks.get("execute.before")(toolHook),
  ]);
  await second.hooks.get("execute.after")({ ...toolHook, status: "error", error: { message: "SYNTHETIC_PRIVATE_ERROR" } });
  await first.hooks.get("execute.after")({ ...toolHook, status: "completed", result: { output: "SYNTHETIC_SECRET" } });
  await until(() => requests.length === 4);

  const spans = requests.flatMap((request) => request.resourceSpans
    .flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans)));
  const byTrace = new Map();
  for (const span of spans) {
    const current = byTrace.get(span.traceId) ?? [];
    current.push(span);
    byTrace.set(span.traceId, current);
  }
  assert.equal(byTrace.size, 2);
  for (const traceSpans of byTrace.values()) {
    assert.deepEqual(traceSpans.map((span) => span.name).sort(), ["aiobs.tool.attempt.after", "aiobs.tool.attempt.before"]);
    const attrs = traceSpans.map(spanAttributes);
    assert.equal(attrs[0]["aiobs.operation.attempt_id"], attrs[1]["aiobs.operation.attempt_id"]);
    assert.notEqual(attrs[0]["aiobs.operation.event_id"], attrs[1]["aiobs.operation.event_id"]);
    assert.equal(attrs[1]["aiobs.operation.result"], "unknown");
  }
  const serialized = JSON.stringify(requests);
  assert.doesNotMatch(serialized, /SYNTHETIC_SECRET|SYNTHETIC_PRIVATE_ERROR|\/synthetic\/location|ses_synthetic|msg_synthetic|call_synthetic/);
  await firstStop();
  await secondStop();
});

test("cleanup allows an in-flight event to flush", async (t) => {
  delete globalThis[seenKey];
  let requests = 0;
  let responses = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      requests++;
      setTimeout(() => { responses++; response.writeHead(200); response.end("{}"); }, 75);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const config = { publicKey: "pk-lf-synthetic", secretKey: "sk-lf-synthetic", baseUrl: `http://127.0.0.1:${server.address().port}` };
  const state = context();
  const stop = await activate(state.ctx, { readConfig: async () => config });
  state.push(base);
  await until(() => requests === 1);
  await stop();
  assert.ok(responses >= 1);
});

test("a full queue drops excess events with one generic warning until capacity returns", async (t) => {
  delete globalThis[seenKey];
  let requests = 0;
  let release;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      requests++;
      if (requests === 1) release = () => { response.writeHead(200); response.end("{}"); };
      else { response.writeHead(200); response.end("{}"); }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const config = { publicKey: "pk-lf-synthetic", secretKey: "sk-lf-synthetic", baseUrl: `http://127.0.0.1:${server.address().port}` };
  const oldWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(" "));
  let stop;
  try {
    const state = context();
    stop = await activate(state.ctx, { readConfig: async () => config });
    for (let i = 0; i < 160; i++) state.push({ ...base, id: `evt_queue_${i}` });
    await until(() => release && warnings.length > 0);
    await delay(50);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /queue is full/);
    assert.doesNotMatch(warnings[0], /SYNTHETIC_SECRET|evt_queue/);
    release();
    release = undefined;
    await until(() => requests === 129);
    await stop();
    stop = undefined;
  } finally {
    if (release && requests === 1) release();
    if (stop) await stop();
    console.warn = oldWarn;
  }
});

test("global or event-only opt-out prevents subscription", async () => {
  const old = process.env.AI_OBSERVATORY_EVENTS_DISABLED;
  process.env.AI_OBSERVATORY_EVENTS_DISABLED = "1";
  try {
    const state = context();
    assert.equal(await activate(state.ctx, { readConfig: async () => { throw new Error("must not read"); } }), undefined);
  } finally {
    if (old === undefined) delete process.env.AI_OBSERVATORY_EVENTS_DISABLED;
    else process.env.AI_OBSERVATORY_EVENTS_DISABLED = old;
  }
});

test("configuration errors are contained without logging private details", async () => {
  const oldWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const state = context();
    assert.equal(await activate(state.ctx, { readConfig: async () => { throw new Error("SYNTHETIC_PRIVATE_CONFIG"); } }), undefined);
    assert.ok(warnings.length);
    assert.doesNotMatch(warnings.join(" "), /SYNTHETIC_PRIVATE_CONFIG/);
  } finally { console.warn = oldWarn; }
});

test("redirects are not followed and failures never log response bodies", async (t) => {
  delete globalThis[seenKey];
  let decoyRequests = 0;
  const decoy = createServer((_request, response) => { decoyRequests++; response.end("{}"); });
  await new Promise((resolve) => decoy.listen(0, "127.0.0.1", resolve));
  const first = createServer((_request, response) => {
    response.writeHead(302, { Location: `http://127.0.0.1:${decoy.address().port}/leak` });
    response.end("SYNTHETIC_SECRET_RESPONSE");
  });
  await new Promise((resolve) => first.listen(0, "127.0.0.1", resolve));
  t.after(() => Promise.all([first, decoy].map((server) => new Promise((resolve) => server.close(resolve)))));
  const config = { publicKey: "pk-lf-synthetic", secretKey: "sk-lf-synthetic", baseUrl: `http://127.0.0.1:${first.address().port}` };
  const warnings = [];
  const oldWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const state = context();
    const stop = await activate(state.ctx, { readConfig: async () => config });
    state.push(base);
    await until(() => warnings.length > 0);
    await stop();
    assert.equal(decoyRequests, 0);
    assert.doesNotMatch(warnings.join(" "), /SYNTHETIC_SECRET|sk-lf-synthetic/);
  } finally { console.warn = oldWarn; }
});

test("inherited proxy settings cannot divert structural events", async (t) => {
  let targetRequests = 0;
  let decoyRequests = 0;
  const target = createServer((request, response) => { request.resume(); request.on("end", () => { targetRequests++; response.writeHead(200); response.end("{}"); }); });
  const decoy = createServer((_request, response) => { decoyRequests++; response.writeHead(500); response.end(); });
  await Promise.all([target, decoy].map((server) => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))));
  t.after(() => Promise.all([target, decoy].map((server) => new Promise((resolve) => server.close(resolve)))));
  const moduleUrl = new URL("../index.js", import.meta.url).href;
  const config = { publicKey: "pk-lf-synthetic", secretKey: "sk-lf-synthetic", baseUrl: `http://127.0.0.1:${target.address().port}` };
  const program = `
    const { activate } = await import(${JSON.stringify(moduleUrl)});
    let emitted = false;
    const ctx = { location: { directory: "/synthetic/project" }, session: { get: async () => ({}) },
      event: { async *subscribe({ signal }) {
        if (!emitted) { emitted = true; yield ${JSON.stringify(base)}; }
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      } } };
    const stop = await activate(ctx, { readConfig: async () => (${JSON.stringify(config)}) });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await stop();
  `;
  const proxy = `http://127.0.0.1:${decoy.address().port}`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", program], {
    env: { ...process.env, AI_OBSERVATORY_DISABLED: "0", AI_OBSERVATORY_EVENTS_DISABLED: "0", NODE_DEBUG: "", NODE_DEBUG_NATIVE: "", HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: "", NODE_USE_ENV_PROXY: "1" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => child.on("exit", resolve));
  assert.equal(code, 0, stderr);
  assert.ok(targetRequests >= 1);
  assert.equal(decoyRequests, 0);
});

test("inherited insecure TLS setting does not disable certificate verification", async (t) => {
  if (spawnSync("openssl", ["version"], { stdio: "ignore" }).status !== 0) return t.skip("openssl unavailable");
  const root = await mkdtemp(join(tmpdir(), "aiobs-events-tls-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const key = join(root, "synthetic.key");
  const cert = join(root, "synthetic.crt");
  const generated = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key,
    "-out", cert, "-days", "1", "-subj", "/CN=synthetic.ts.net"], { stdio: "ignore" });
  assert.equal(generated.status, 0);
  let requests = 0;
  let handshakeErrors = 0;
  const target = createHttpsServer({ key: await readFile(key), cert: await readFile(cert) }, (_request, response) => { requests++; response.end("{}"); });
  target.on("tlsClientError", () => { handshakeErrors++; });
  await new Promise((resolve) => target.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => target.close(resolve)));
  const moduleUrl = new URL("../index.js", import.meta.url).href;
  const config = { publicKey: "pk-lf-synthetic", secretKey: "sk-lf-synthetic", baseUrl: `https://synthetic.ts.net:${target.address().port}` };
  const program = `
    import dns from "node:dns";
    dns.lookup = (_host, options, callback) => {
      const cb = typeof options === "function" ? options : callback;
      if (options && options.all) cb(null, [{ address: "127.0.0.1", family: 4 }]);
      else cb(null, "127.0.0.1", 4);
    };
    const { activate } = await import(${JSON.stringify(moduleUrl)});
    let emitted = false;
    const ctx = { location: { directory: "/synthetic/project" }, session: { get: async () => ({}) },
      event: { async *subscribe({ signal }) {
        if (!emitted) { emitted = true; yield ${JSON.stringify(base)}; }
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      } } };
    const stop = await activate(ctx, { readConfig: async () => (${JSON.stringify(config)}) });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await stop();
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", program], {
    env: { ...process.env, AI_OBSERVATORY_DISABLED: "0", AI_OBSERVATORY_EVENTS_DISABLED: "0", NODE_DEBUG: "", NODE_DEBUG_NATIVE: "", NODE_TLS_REJECT_UNAUTHORIZED: "0", NODE_USE_ENV_PROXY: "0" },
    stdio: "ignore",
  });
  const code = await new Promise((resolve) => child.on("exit", resolve));
  assert.equal(code, 0);
  assert.equal(requests, 0);
  assert.ok(handshakeErrors > 0, "synthetic TLS handshake was not attempted");
});
