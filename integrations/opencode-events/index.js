/** Optional structural OpenCode events. No prompt, tool output or error text is exported. */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const environment = "ai-observatory-opencode-events";
const producerVersion = "0.3.0";
const types = [
  "session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
  "session.compaction.started", "session.compaction.ended", "session.compaction.failed",
  "permission.asked", "permission.replied",
];
const seenKey = Symbol.for("ai-observatory.structural-events.seen.v1");
const identifier = /^[A-Za-z0-9_-]{1,160}$/;
const permissionIdentifier = /^per[A-Za-z0-9_-]{1,157}$/;
const sourceVersionPattern = /^v?[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/;
const hash = (value) => createHash("sha256").update(value).digest("hex");
const attribute = (key, value) => ({ key, value: { stringValue: value } });
const counter = (key, value) => attribute(key, String(value));
const exportDurationBuckets = [
  { field: "export_duration_lt_10_ms", upperUs: 10_000 },
  { field: "export_duration_10_to_lt_50_ms", upperUs: 50_000 },
  { field: "export_duration_50_to_lt_100_ms", upperUs: 100_000 },
  { field: "export_duration_100_to_lt_500_ms", upperUs: 500_000 },
  { field: "export_duration_500_to_lt_1000_ms", upperUs: 1_000_000 },
  { field: "export_duration_ge_1000_ms", upperUs: Infinity },
];

export function validateConfig(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (!/^pk-lf-[A-Za-z0-9_-]+$/.test(value.publicKey ?? "")) return false;
  if (!/^sk-lf-[A-Za-z0-9_-]+$/.test(value.secretKey ?? "")) return false;
  if (typeof value.baseUrl !== "string") return false;
  let url;
  try { url = new URL(value.baseUrl); } catch { return false; }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return false;
  if (!url.port || value.baseUrl !== url.origin) return false;
  return (url.protocol === "http:" && url.hostname === "127.0.0.1") ||
    (url.protocol === "https:" && url.hostname.endsWith(".ts.net"));
}

export async function readConfig(root = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")) {
  if (!isAbsolute(root)) return null;
  const directory = join(root, "ai-observatory");
  let file;
  try {
    const parent = await lstat(directory);
    if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid() || parent.mode & 0o077) return null;
    file = await open(join(directory, "opencode-global.json"), constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077 || info.size > 8192) return null;
    const value = JSON.parse(await file.readFile({ encoding: "utf8" }));
    return validateConfig(value) ? value : null;
  } catch { return null; }
  finally { await file?.close(); }
}

export function encodeEvent(event) {
  if (!event || !types.includes(event.type) || typeof event.id !== "string" || !identifier.test(event.id)) return null;
  const session = event.data?.sessionID;
  if (typeof session !== "string" || !identifier.test(session)) return null;
  if (!Number.isSafeInteger(event.created) || event.created <= 0) return null;
  let name = event.type.replace("session.", "aiobs.");
  let permission;
  if (event.type === "permission.asked" || event.type === "permission.replied") {
    permission = event.type === "permission.asked" ? event.data?.id : event.data?.requestID;
    if (typeof permission !== "string" || !permissionIdentifier.test(permission)) return null;
    name = event.type.replace("permission.", "aiobs.permission.");
    if (event.type === "permission.replied") {
      const reply = event.data?.reply;
      name += "." + (["once", "always", "reject"].includes(reply) ? reply : "unknown");
    }
  }
  if (event.type === "session.execution.interrupted") {
    const reason = event.data?.reason;
    name += "." + (["user", "shutdown", "superseded", "inactivity"].includes(reason) ? reason : "unknown");
  }
  if (event.type.startsWith("session.compaction.")) {
    const reason = event.data?.reason;
    name += "." + (["auto", "manual"].includes(reason) ? reason : "unknown");
  }
  const traceId = hash(permission === undefined
    ? `aiobs.structural.trace.v1:${event.id}`
    : `aiobs.permission.trace.v1:${session}:${permission}`).slice(0, 32);
  const spanId = hash(`aiobs.structural.span.v1:${event.id}`).slice(0, 16);
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return null;
  const nanos = String(BigInt(event.created) * 1_000_000n);
  const attributes = [attribute("langfuse.observation.type", "event"), attribute("session.id", session),
    attribute("langfuse.trace.name", "OpenCode structural event")];
  if (event.type === "session.compaction.ended" || event.type === "session.compaction.failed") {
    const tokens = event.data?.tokens;
    const fields = { input: tokens?.input, output: tokens?.output, reasoning: tokens?.reasoning,
      cache_read: tokens?.cache?.read, cache_write: tokens?.cache?.write };
    const usage = Object.fromEntries(Object.entries(fields).filter(([, value]) => Number.isSafeInteger(value) && value >= 0));
    if (Object.keys(usage).length) attributes.push(attribute("langfuse.observation.usage_details", JSON.stringify(usage)));
  }
  return { resourceSpans: [{
    resource: { attributes: [attribute("service.name", "ai-observatory-structural-events"), attribute("langfuse.environment", environment)] },
    scopeSpans: [{ scope: { name: "ai-observatory.opencode-events", version: "1" }, spans: [{
      traceId, spanId, name, kind: 1, startTimeUnixNano: nanos, endTimeUnixNano: nanos,
      attributes, status: {},
    }] }],
  }] };
}

function safeSourceVersion(value) {
  return typeof value === "string" && sourceVersionPattern.test(value) ? value : "unknown";
}

function keyedIdentity(key, purpose, location, ...ids) {
  if (typeof key !== "string" || !key || typeof location?.directory !== "string" || !location.directory) return null;
  return createHmac("sha256", key)
    .update(JSON.stringify([
      `aiobs.${purpose}.v1`,
      location.directory,
      location.workspaceID ?? null,
      ...ids,
    ]))
    .digest("hex");
}

/** Encode only the pinned tool-hook identities and allowlisted execution status. */
export function encodeToolHook(phase, event, options = {}) {
  if (!["before", "after"].includes(phase) || !event || typeof event !== "object") return null;
  const session = event.sessionID;
  const message = event.messageID;
  const call = event.id;
  const { key, location } = options;
  const sourceVersion = safeSourceVersion(options.sourceVersion);
  const observedAt = options.observedAt ?? Date.now();
  if (![session, message, call].every((value) => typeof value === "string" && identifier.test(value))) return null;
  if (!Number.isSafeInteger(observedAt) || observedAt <= 0) return null;

  const sourceNamespace = `opencode.${sourceVersion}.tool.execute`;
  const sessionId = keyedIdentity(key, "session", location, sourceNamespace, session);
  const envelopeId = keyedIdentity(key, "operation.envelope", location, sourceNamespace, session, message);
  const attemptId = keyedIdentity(key, "operation.attempt", location, sourceNamespace, session, message, call);
  const eventId = keyedIdentity(key, `operation.event.${phase}`, location, sourceNamespace, session, message, call);
  if (!sessionId || !envelopeId || !attemptId || !eventId) return null;

  const traceId = envelopeId.slice(0, 32);
  const spanId = eventId.slice(0, 16);
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return null;
  const state = phase === "before" ? "queued" : "terminal";
  const attributes = [
    attribute("langfuse.observation.type", "event"),
    attribute("session.id", sessionId),
    attribute("langfuse.trace.name", "OpenCode tool attempt"),
    attribute("aiobs.source.namespace", sourceNamespace),
    attribute("aiobs.source.version", sourceVersion),
    attribute("aiobs.producer.version", producerVersion),
    attribute("aiobs.operation.kind", "tool_attempt"),
    attribute("aiobs.operation.event_id", eventId),
    attribute("aiobs.operation.envelope_id", envelopeId),
    attribute("aiobs.operation.attempt_id", attemptId),
    attribute("aiobs.operation.admission_id.availability", "unavailable"),
    attribute("aiobs.operation.admission_id.reason", "source_did_not_supply"),
    attribute("aiobs.operation.logical_id.availability", "unavailable"),
    attribute("aiobs.operation.logical_id.reason", "source_did_not_supply"),
    attribute("aiobs.operation.parent_attempt_id.availability", "unavailable"),
    attribute("aiobs.operation.parent_attempt_id.reason", "source_did_not_supply"),
    ...(phase === "before" ? [
      attribute("aiobs.operation.terminal_event_id.availability", "unavailable"),
      attribute("aiobs.operation.terminal_event_id.reason", "terminal_hook_not_observed"),
    ] : [
      attribute("aiobs.operation.terminal_event_id", eventId),
    ]),
    attribute("aiobs.operation.hook_phase", phase),
    attribute("aiobs.operation.execution_state", state),
    attribute("aiobs.operation.result", "unknown"),
    attribute("aiobs.operation.result_reason", phase === "before"
      ? "attempt_not_terminal"
      : "tool_specific_result_contract_missing"),
    attribute("aiobs.operation.timestamp_basis", "plugin_hook_observed_at"),
    attribute("aiobs.operation.clock_uncertainty", "unknown"),
  ];
  if (phase === "after") {
    if (["completed", "error"].includes(event.status)) {
      attributes.push(
        attribute("aiobs.operation.source_status", event.status),
        attribute("aiobs.operation.source_status.availability", "reported"),
      );
    } else if (event.status === undefined) {
      attributes.push(
        attribute("aiobs.operation.source_status.availability", "missing"),
        attribute("aiobs.operation.source_status.reason", "source_field_missing"),
      );
    } else {
      attributes.push(
        attribute("aiobs.operation.source_status", "unknown"),
        attribute("aiobs.operation.source_status.availability", "unknown"),
        attribute("aiobs.operation.source_status.reason", "unsupported_source_value"),
      );
    }
  }

  const nanos = String(BigInt(observedAt) * 1_000_000n);
  return {
    eventId,
    payload: {
      resourceSpans: [{
        resource: { attributes: [
          attribute("service.name", "ai-observatory-structural-events"),
          attribute("langfuse.environment", environment),
        ] },
        scopeSpans: [{
          scope: { name: "ai-observatory.opencode-tool-attempts", version: producerVersion },
          spans: [{
            traceId,
            spanId,
            name: `aiobs.tool.attempt.${phase}`,
            kind: 1,
            startTimeUnixNano: nanos,
            endTimeUnixNano: nanos,
            attributes,
            status: {},
          }],
        }],
      }],
    },
  };
}

/** Encode scalar producer health only; it is deliberately outside the structural queue. */
export function encodeHealthSnapshot(snapshot, options = {}) {
  const { key, observedAt = Date.now() } = options;
  if (!snapshot || typeof snapshot !== "object" || typeof key !== "string" || !key ||
    !identifier.test(snapshot.epoch ?? "") || !Number.isSafeInteger(observedAt) || observedAt <= 0) return null;
  const numeric = ["queue_depth", "queue_capacity", "queue_admitted", "queue_dropped",
    "unique_emitted", "export_succeeded", "export_failed", "unflushed",
    "export_attempts", "rejection_count_covered_requests",
    "rejection_count_pending_requests",
    "export_duration_count", "export_duration_sum_us", "export_duration_max_us",
    ...exportDurationBuckets.map(({ field }) => field),
    "rejected_spans", "rejection_count_unavailable", "shutdown_flush_failures"];
  if (!numeric.every((name) => Number.isSafeInteger(snapshot[name]) && snapshot[name] >= 0)) return null;
  const durationBucketTotal = exportDurationBuckets.reduce((total, { field }) => total + snapshot[field], 0);
  if (!Number.isSafeInteger(durationBucketTotal) ||
    durationBucketTotal !== snapshot.export_duration_count ||
    snapshot.export_duration_count > snapshot.export_attempts ||
    snapshot.export_duration_max_us > snapshot.export_duration_sum_us ||
    snapshot.rejection_count_covered_requests + snapshot.rejection_count_unavailable +
      snapshot.rejection_count_pending_requests !== snapshot.export_attempts ||
    snapshot.rejected_spans > snapshot.rejection_count_covered_requests ||
    snapshot.export_succeeded + snapshot.export_failed > snapshot.export_attempts) return null;
  if (!["active", "disconnected", "stopped"].includes(snapshot.connection_state)) return null;
  const identity = (purpose, length) => createHmac("sha256", key)
    .update(JSON.stringify([`aiobs.producer-health.v1.${purpose}`, snapshot.epoch, snapshot.sequence]))
    .digest("hex").slice(0, length);
  const traceId = identity("trace", 32);
  const spanId = identity("span", 16);
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return null;
  const attributes = [
    attribute("langfuse.observation.type", "event"),
    attribute("langfuse.trace.name", "AI Observatory producer health"),
    attribute("aiobs.health.kind", "producer_delivery"),
    attribute("aiobs.producer.version", producerVersion),
    attribute("aiobs.producer.epoch", snapshot.epoch),
    attribute("aiobs.producer.connection_state", snapshot.connection_state),
    ...numeric.map((name) => counter(`aiobs.producer.${name}`, snapshot[name])),
  ];
  for (const name of ["last_heartbeat_ms", "last_export_success_ms", "disconnect_started_ms",
    "last_disconnect_started_ms", "last_disconnect_ended_ms"]) {
    if (snapshot[name] === null) attributes.push(attribute(`aiobs.producer.${name}.availability`, "unavailable"));
    else if (Number.isSafeInteger(snapshot[name]) && snapshot[name] > 0) attributes.push(counter(`aiobs.producer.${name}`, snapshot[name]));
    else return null;
  }
  if (snapshot.last_disconnect_started_ms !== null && snapshot.last_disconnect_ended_ms !== null &&
    snapshot.last_disconnect_ended_ms < snapshot.last_disconnect_started_ms) return null;
  const nanos = String(BigInt(observedAt) * 1_000_000n);
  return {
    resourceSpans: [{ resource: { attributes: [
      attribute("service.name", "ai-observatory-producer-health"),
      attribute("langfuse.environment", environment),
    ] }, scopeSpans: [{ scope: { name: "ai-observatory.producer-health", version: producerVersion },
      spans: [{ traceId, spanId, name: "aiobs.producer.health", kind: 1,
        startTimeUnixNano: nanos, endTimeUnixNano: nanos, attributes, status: {} }],
    }] }],
  };
}

function spanCount(body) {
  if (!body || !Array.isArray(body.resourceSpans)) return null;
  let count = 0;
  for (const resource of body.resourceSpans) {
    if (!Array.isArray(resource?.scopeSpans)) return null;
    for (const scope of resource.scopeSpans) {
      if (!Array.isArray(scope?.spans)) return null;
      count += scope.spans.length;
    }
  }
  return Number.isSafeInteger(count) && count > 0 ? count : null;
}

function rejectedSpanCount(value, sentSpans) {
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 && value <= sentSpans ? value : null;
}

function send(config, body, setRequest) {
  const startedAt = process.hrtime.bigint();
  return new Promise((resolve) => {
    let finished = false;
    const finish = (ok, rejectedSpans) => {
      if (finished) return;
      finished = true;
      const elapsed = process.hrtime.bigint() - startedAt;
      resolve({
        ok,
        rejectedSpans,
        durationUs: elapsed > 0n ? Number(elapsed / 1_000n) : 0,
      });
    };
    try {
      const sentSpans = spanCount(body);
      // The structural producer intentionally emits one queued span per export request.
      if (sentSpans !== 1) return finish(false, null);
      const url = new URL("/api/public/otel/v1/traces", config.baseUrl);
      const payload = JSON.stringify(body);
      const authorization = "Basic " + Buffer.from(`${config.publicKey}:${config.secretKey}`).toString("base64");
      const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
        method: "POST", agent: false, rejectUnauthorized: true, timeout: 5000,
        headers: { Authorization: authorization, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
      }, (response) => {
        const chunks = [];
        let size = 0;
        response.on("data", (chunk) => {
          size += chunk.length;
          if (size <= 65536) chunks.push(chunk);
          else response.destroy();
        });
        response.on("error", () => finish(false, null));
        response.on("aborted", () => finish(false, null));
        response.on("end", () => {
          if (response.statusCode !== 200 || size > 65536) return finish(false, null);
          try {
            const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (!result || typeof result !== "object" || Array.isArray(result)) return finish(false, null);
            // OTLP full success leaves partialSuccess unset; partial success must include rejectedSpans.
            if (result.partialSuccess === undefined) {
              const fullSuccess = Object.keys(result).length === 0;
              return finish(fullSuccess, fullSuccess ? 0 : null);
            }
            if (Object.keys(result).some((key) => key !== "partialSuccess")) return finish(false, null);
            if (!result.partialSuccess || typeof result.partialSuccess !== "object" ||
              Array.isArray(result.partialSuccess)) return finish(false, null);
            if (Object.keys(result.partialSuccess).some((key) =>
              !["rejectedSpans", "errorMessage"].includes(key)) ||
              (result.partialSuccess.errorMessage !== undefined &&
                result.partialSuccess.errorMessage !== null &&
                typeof result.partialSuccess.errorMessage !== "string")) return finish(false, null);
            const rejected = rejectedSpanCount(result.partialSuccess.rejectedSpans, sentSpans);
            if (rejected === null) return finish(false, null);
            finish(rejected === 0, rejected);
          } catch { finish(false, null); }
        });
      });
      setRequest(request);
      request.on("timeout", () => request.destroy());
      request.on("error", () => finish(false, null));
      request.end(payload);
    } catch { finish(false, null); }
  });
}

function sameLocation(left, right) {
  return left?.directory === right?.directory &&
    (left?.workspaceID ?? null) === (right?.workspaceID ?? null);
}

async function belongsToLocation(ctx, sessionID) {
  if (!ctx.location?.directory || typeof sessionID !== "string") return false;
  try {
    const session = await ctx.session.get({ sessionID });
    return sameLocation(ctx.location, session?.location);
  } catch {
    return false;
  }
}

async function belongs(ctx, event) {
  const own = ctx.location;
  if (!own?.directory) return false;
  if (event.location?.directory) return sameLocation(own, event.location);
  return belongsToLocation(ctx, event.data?.sessionID);
}

export async function activate(ctx, options = {}) {
  if (process.env.AI_OBSERVATORY_DISABLED === "1" || process.env.AI_OBSERVATORY_EVENTS_DISABLED === "1") return;
  if (/(http|net|tls|undici|\*)/i.test(`${process.env.NODE_DEBUG ?? ""},${process.env.NODE_DEBUG_NATIVE ?? ""}`)) return;
  if (typeof ctx?.event?.subscribe !== "function" || typeof ctx?.session?.get !== "function" || !ctx?.location?.directory) {
    console.warn("[AI Observatory] Structural event capture is unavailable for this OpenCode location.");
    return;
  }
  let config;
  try { config = await (options.readConfig ?? readConfig)(); }
  catch { console.warn("[AI Observatory] Structural event capture could not read its private configuration."); return; }
  if (!validateConfig(config)) {
    console.warn("[AI Observatory] Structural event capture disabled: private credentials are missing or unsafe.");
    return;
  }
  const abort = new AbortController();
  const seen = globalThis[seenKey] instanceof Map ? globalThis[seenKey] : (globalThis[seenKey] = new Map());
  const queue = [];
  const registrations = [];
  const locationScope = JSON.stringify([ctx.location.directory, ctx.location.workspaceID ?? null]);
  let stopped = false;
  let closing = false;
  let draining = false;
  let queueFullReported = false;
  let drainPromise = Promise.resolve();
  let activeRequest;
  let structuralInFlight = 0;
  const health = {
    epoch: randomBytes(16).toString("hex"),
    sequence: 0,
    queue_admitted: 0,
    queue_dropped: 0,
    unique_emitted: 0,
    export_succeeded: 0,
    export_failed: 0,
    export_attempts: 0,
    rejection_count_covered_requests: 0,
    export_duration_count: 0,
    export_duration_sum_us: 0,
    export_duration_max_us: 0,
    ...Object.fromEntries(exportDurationBuckets.map(({ field }) => [field, 0])),
    rejected_spans: 0,
    rejection_count_unavailable: 0,
    shutdown_flush_failures: 0,
    connection_state: "active",
    disconnect_started_ms: null,
    last_disconnect_started_ms: null,
    last_disconnect_ended_ms: null,
    last_heartbeat_ms: null,
    last_export_success_ms: null,
  };
  let healthTimer;
  let healthPublishing = false;
  let healthPending = false;
  const healthRequests = new Set();
  let shutdownFlushFailureRecorded = false;
  const recordShutdownFlushFailure = () => {
    if (shutdownFlushFailureRecorded) return;
    shutdownFlushFailureRecorded = true;
    health.shutdown_flush_failures++;
  };
  const recordExport = (result) => {
    if (Number.isSafeInteger(result.durationUs) && result.durationUs >= 0) {
      health.export_duration_count++;
      health.export_duration_sum_us += result.durationUs;
      health.export_duration_max_us = Math.max(health.export_duration_max_us, result.durationUs);
      const bucket = exportDurationBuckets.find(({ upperUs }) => result.durationUs < upperUs);
      if (bucket) health[bucket.field]++;
    }
    if (result.rejectedSpans === null) health.rejection_count_unavailable++;
    else {
      health.rejection_count_covered_requests++;
      health.rejected_spans += result.rejectedSpans;
    }
  };
  const healthSnapshot = (unflushed = queue.length + structuralInFlight) => ({
    ...health,
    sequence: health.sequence++,
    queue_depth: queue.length,
    queue_capacity: 128,
    rejection_count_pending_requests: Math.max(
      0,
      health.export_attempts - health.rejection_count_covered_requests - health.rejection_count_unavailable,
    ),
    unflushed,
  });
  const publishHealth = () => {
    healthTimer = undefined;
    if (healthPublishing) {
      healthPending = true;
      return;
    }
    if (stopped) return;
    healthPublishing = true;
    health.last_heartbeat_ms = Date.now();
    const payload = encodeHealthSnapshot(healthSnapshot(), { key: config.secretKey });
    if (!payload) {
      healthPublishing = false;
      return;
    }
    let request;
    void send(config, payload, (value) => {
      request = value;
      healthRequests.add(value);
    })
      .catch(() => false)
      .finally(() => {
        if (request) healthRequests.delete(request);
        healthPublishing = false;
        if (healthPending && !stopped) {
          healthPending = false;
          scheduleHealth();
        }
      });
  };
  const scheduleHealth = () => {
    if (!healthTimer && !stopped) healthTimer = setTimeout(publishHealth, 250);
  };
  const heartbeatMs = Number.isSafeInteger(options.healthHeartbeatMs) && options.healthHeartbeatMs >= 10
    ? options.healthHeartbeatMs
    : 60_000;
  const healthHeartbeat = setInterval(scheduleHealth, heartbeatMs);
  scheduleHealth();
  const enqueue = (dedupeKey, payload) => {
    if (stopped || closing || seen.has(dedupeKey)) return;
    if (queue.length >= 128) {
      if (!queueFullReported) console.warn("[AI Observatory] Structural event queue is full; events may be missing.");
      queueFullReported = true;
      health.queue_dropped++;
      scheduleHealth();
      return;
    }
    seen.set(dedupeKey, true);
    if (seen.size > 8192) seen.delete(seen.keys().next().value);
    queue.push(payload);
    health.queue_admitted++;
    scheduleHealth();
    if (!draining) drainPromise = drain().catch(() => { if (!stopped) console.warn("[AI Observatory] Structural event export failed; events may be missing."); });
  };
  const drain = async () => {
    if (draining || stopped) return;
    draining = true;
    try {
      while (!stopped && queue.length) {
        const payload = queue.shift();
        queueFullReported = false;
        let result = { ok: false, rejectedSpans: null, durationUs: null };
        structuralInFlight++;
        health.export_attempts++;
        try { result = await send(config, payload, (request) => { activeRequest = request; }); }
        catch { /* Failed sends must not prevent the remaining queue from draining. */ }
        finally {
          structuralInFlight--;
          activeRequest = undefined;
        }
        recordExport(result);
        health.unique_emitted++;
        if (result.ok) {
          health.export_succeeded++;
          health.last_export_success_ms = Date.now();
        } else {
          health.export_failed++;
          if (closing) recordShutdownFlushFailure();
        }
        scheduleHealth();
        if (!result.ok && !stopped) console.warn("[AI Observatory] Structural event export failed; events may be missing.");
      }
    } finally { draining = false; }
  };
  const pause = () => new Promise((resolve) => {
    const done = () => { clearTimeout(timer); abort.signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, 1000);
    abort.signal.addEventListener("abort", done, { once: true });
    if (abort.signal.aborted) done();
  });
  const events = (async () => {
    while (!closing && !stopped) {
      try {
        for await (const event of ctx.event.subscribe({ signal: abort.signal, types })) {
          try {
            const payload = encodeEvent(event);
            if (payload && await belongs(ctx, event)) enqueue(`${locationScope}\0event\0${event.id}`, payload);
          } catch { console.warn("[AI Observatory] A structural event could not be recorded."); }
        }
      } catch { /* The stream is retried after a bounded pause. */ }
      if (!closing && !stopped) {
        health.connection_state = "disconnected";
        health.disconnect_started_ms ??= Date.now();
        health.last_disconnect_started_ms = health.disconnect_started_ms;
        scheduleHealth();
        console.warn("[AI Observatory] Structural event stream disconnected; events may be missing.");
        await pause();
        health.connection_state = "active";
        health.last_disconnect_ended_ms = Date.now();
        health.disconnect_started_ms = null;
        scheduleHealth();
      }
    }
  })();
  const disposeToolHooks = async () => {
    await Promise.allSettled(registrations.map((registration) =>
      Promise.resolve().then(() => registration.dispose())));
    registrations.length = 0;
  };
  if (typeof ctx.tool?.hook === "function") {
    try {
      for (const phase of ["before", "after"]) {
        const registration = await ctx.tool.hook(`execute.${phase}`, async (event) => {
          if (stopped || closing) return;
          try {
            const encoded = encodeToolHook(phase, event, {
              key: config.secretKey,
              location: ctx.location,
              sourceVersion: ctx.app?.version,
            });
            if (encoded && await belongsToLocation(ctx, event.sessionID)) {
              enqueue(`${locationScope}\0tool\0${encoded.eventId}`, encoded.payload);
            }
          } catch {
            console.warn("[AI Observatory] A tool attempt event could not be recorded.");
          }
        });
        if (!registration || typeof registration.dispose !== "function") {
          throw new Error("Tool hook registration is unavailable");
        }
        registrations.push(registration);
      }
    } catch {
      await disposeToolHooks();
      console.warn("[AI Observatory] Tool attempt capture is unavailable for this OpenCode version.");
    }
  } else {
    console.warn("[AI Observatory] Tool attempt capture is unavailable for this OpenCode version.");
  }
  const boundedWait = (promise, milliseconds) => new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    void promise.then(() => { clearTimeout(timer); resolve(); }, () => { clearTimeout(timer); resolve(); });
  });
  return async () => {
    closing = true;
    await disposeToolHooks();
    abort.abort();
    await boundedWait(events, 1000);
    await boundedWait(drainPromise, 5000);
    if (queue.length || activeRequest || structuralInFlight) {
      recordShutdownFlushFailure();
      activeRequest?.destroy();
      await boundedWait(drainPromise, 1000);
    }
    stopped = true;
    activeRequest?.destroy();
    for (const request of healthRequests) request.destroy();
    health.connection_state = "stopped";
    if (healthTimer) clearTimeout(healthTimer);
    healthTimer = undefined;
    clearInterval(healthHeartbeat);
    const finalHealth = encodeHealthSnapshot(healthSnapshot(), { key: config.secretKey });
    let finalHealthRequest;
    if (finalHealth) await boundedWait(
      send(config, finalHealth, (request) => {
        finalHealthRequest = request;
        healthRequests.add(request);
      })
        .catch(() => false)
        .finally(() => { if (finalHealthRequest) healthRequests.delete(finalHealthRequest); }),
      1000,
    );
    if (queue.length || activeRequest) console.warn("[AI Observatory] Structural event shutdown could not flush all events.");
    queue.length = 0;
    activeRequest?.destroy();
    for (const request of healthRequests) request.destroy();
  };
}

export default { id: "ai-observatory.structural-events", setup: activate };
