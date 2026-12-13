/**
 * Opt-in adapter-only R7 benchmark using synthetic OpenCode hooks and a fake,
 * loopback OTLP collector. It does not run the OpenCode CLI or contact Langfuse.
 */

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { activate } from "../integrations/opencode-global/index.js";

export const ROOT = fileURLToPath(new URL("../", import.meta.url));
export const PROTOCOL_PATH = new URL(
  "./fixtures/overhead-benchmark/v1/protocol.json",
  import.meta.url,
);
const CHECKSUM_PATH = new URL(
  "./fixtures/overhead-benchmark/v1/SHA256SUMS",
  import.meta.url,
);
const SOURCE_PATHS = [
  "tests/benchmark_opencode_overhead.mjs",
  "tests/fixtures/overhead-benchmark/v1/protocol.json",
  "integrations/opencode-global/index.js",
  "integrations/opencode-global/prepare.js",
  "integrations/opencode-global/package.json",
  "integrations/opencode-global/package-lock.json",
];
const SYNTHETIC_PUBLIC_KEY = "pk-lf-r7-synthetic";
const SYNTHETIC_SECRET_KEY = "sk-lf-r7-synthetic";
const EXPECTED_AUTH =
  "Basic " +
  Buffer.from(`${SYNTHETIC_PUBLIC_KEY}:${SYNTHETIC_SECRET_KEY}`).toString(
    "base64",
  );
const RUN_FIELDS = new Set([
  "schema_version",
  "cohort_id",
  "protocol_sha256",
  "pair_id",
  "replicate_id",
  "workload_id",
  "arm",
  "order_assignment",
  "order_position",
  "run_id",
  "run_state",
  "terminal_reason",
  "environment",
  "conditions",
  "workload",
  "collector",
  "measurements",
]);

function exactKeys(value, expected) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).sort().join("\0") === [...expected].sort().join("\0")
  );
}

function identifier(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,96}$/.test(value);
}

export function validateProtocol(protocol) {
  if (
    !exactKeys(protocol, [
      "schema_version",
      "protocol_id",
      "cohort_id",
      "harness_version",
      "workloads",
      "replicates_per_workload",
      "order_schedule",
      "cache_condition",
      "reset_protocol_id",
      "cleanup_grace_seconds",
      "collector",
      "limits",
    ]) ||
    protocol.schema_version !== "aiobs.r7-synthetic-overhead-protocol.v1" ||
    !identifier(protocol.protocol_id) ||
    !identifier(protocol.cohort_id) ||
    !identifier(protocol.harness_version) ||
    !identifier(protocol.reset_protocol_id) ||
    protocol.order_schedule !== "alternate_baseline_candidate_by_replicate" ||
    protocol.cache_condition !== "fresh_process_os_cache_uncontrolled" ||
    !Array.isArray(protocol.workloads) ||
    !protocol.workloads.length ||
    protocol.workloads.length > 8 ||
    !Number.isSafeInteger(protocol.replicates_per_workload) ||
    protocol.replicates_per_workload < 2 ||
    protocol.replicates_per_workload > 10 ||
    !Number.isFinite(protocol.cleanup_grace_seconds) ||
    protocol.cleanup_grace_seconds < 5.25 ||
    protocol.cleanup_grace_seconds > 30 ||
    !exactKeys(protocol.collector, [
      "kind",
      "response_status",
      "response_body",
      "retain_payloads",
    ]) ||
    protocol.collector.kind !== "fake-loopback-otlp-v1" ||
    protocol.collector.response_status !== 200 ||
    protocol.collector.response_body !== "{}" ||
    protocol.collector.retain_payloads !== false ||
    !exactKeys(protocol.limits, [
      "max_runs",
      "worker_timeout_seconds",
      "max_collector_request_bytes",
      "max_turns_per_workload",
    ]) ||
    !Number.isSafeInteger(protocol.limits.max_turns_per_workload) ||
    protocol.limits.max_turns_per_workload < 1 ||
    protocol.limits.max_turns_per_workload > 100 ||
    !Number.isSafeInteger(protocol.limits.max_runs) ||
    protocol.limits.max_runs < 1 ||
    protocol.limits.max_runs > 100 ||
    !Number.isSafeInteger(protocol.limits.worker_timeout_seconds) ||
    protocol.limits.worker_timeout_seconds < 1 ||
    protocol.limits.worker_timeout_seconds > 120 ||
    !Number.isSafeInteger(protocol.limits.max_collector_request_bytes) ||
    protocol.limits.max_collector_request_bytes < 1024 ||
    protocol.limits.max_collector_request_bytes > 16 * 1024 * 1024
  ) {
    throw new TypeError("Unsupported synthetic overhead protocol.");
  }

  const ids = new Set();
  let totalRuns = 0;
  for (const workload of protocol.workloads) {
    if (
      !exactKeys(workload, ["id", "turn_count"]) ||
      !identifier(workload.id) ||
      ids.has(workload.id) ||
      !Number.isSafeInteger(workload.turn_count) ||
      workload.turn_count < 1 ||
      workload.turn_count > protocol.limits.max_turns_per_workload
    ) {
      throw new TypeError("Invalid synthetic workload definition.");
    }
    ids.add(workload.id);
    totalRuns += protocol.replicates_per_workload * 2;
  }
  if (totalRuns > protocol.limits.max_runs) {
    throw new TypeError("Synthetic overhead protocol exceeds its declared budget.");
  }
  return protocol;
}

export function buildSchedule(protocol) {
  validateProtocol(protocol);
  const schedule = [];
  for (const workload of protocol.workloads) {
    for (
      let replicate = 1;
      replicate <= protocol.replicates_per_workload;
      replicate += 1
    ) {
      const orderAssignment =
        replicate % 2 === 1 ? "baseline_first" : "candidate_first";
      const arms =
        orderAssignment === "baseline_first"
          ? ["baseline", "candidate"]
          : ["candidate", "baseline"];
      const pairId = `r7-${workload.id}-rep-${String(replicate).padStart(2, "0")}`;
      arms.forEach((arm, index) => {
        schedule.push({
          cohort_id: protocol.cohort_id,
          pair_id: pairId,
          replicate_id: `rep-${String(replicate).padStart(2, "0")}`,
          workload_id: workload.id,
          turn_count: workload.turn_count,
          arm,
          order_assignment: orderAssignment,
          order_position: index + 1,
          run_id: `${pairId}-${arm}`,
        });
      });
    }
  }
  return schedule;
}

function finiteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validateRun(run, protocol, protocolDigest, sourceDigest) {
  if (
    !exactKeys(run, RUN_FIELDS) ||
    run.schema_version !== "aiobs.r7-synthetic-overhead-run.v1" ||
    run.cohort_id !== protocol.cohort_id ||
    run.protocol_sha256 !== protocolDigest ||
    !identifier(run.pair_id) ||
    !identifier(run.replicate_id) ||
    !identifier(run.workload_id) ||
    !["baseline", "candidate"].includes(run.arm) ||
    !["baseline_first", "candidate_first"].includes(run.order_assignment) ||
    ![1, 2].includes(run.order_position) ||
    !identifier(run.run_id) ||
    !["completed", "unresolved", "censored", "aborted"].includes(run.run_state) ||
    (run.run_state === "completed" && run.terminal_reason !== null) ||
    (run.run_state !== "completed" && !identifier(run.terminal_reason)) ||
    !exactKeys(run.environment, [
      "harness_version",
      "harness_commit",
      "measurement_source_sha256",
      "node_version",
      "platform",
      "architecture",
      "logical_cpu_count",
      "plugin_version",
      "worktree_state",
    ]) ||
    run.environment.harness_version !== protocol.harness_version ||
    !/^[a-f0-9]{40,64}$/.test(run.environment.harness_commit) ||
    !/^[a-f0-9]{64}$/.test(run.environment.measurement_source_sha256) ||
    run.environment.measurement_source_sha256 !== sourceDigest ||
    !["clean", "modified"].includes(run.environment.worktree_state) ||
    run.environment.plugin_version !== "0.7.0" ||
    !Number.isSafeInteger(run.environment.logical_cpu_count) ||
    run.environment.logical_cpu_count < 1 ||
    !exactKeys(run.conditions, [
      "comparison",
      "cache_condition",
      "reset_protocol_id",
      "collector_kind",
      "model_calls",
      "persistent_storage",
    ]) ||
    run.conditions.comparison !== "synthetic_adapter_disabled_vs_enabled" ||
    run.conditions.cache_condition !== protocol.cache_condition ||
    run.conditions.reset_protocol_id !== protocol.reset_protocol_id ||
    run.conditions.collector_kind !== protocol.collector.kind ||
    run.conditions.model_calls !== 0 ||
    run.conditions.persistent_storage !== false ||
    !exactKeys(run.workload, [
      "turn_count",
      "events_per_turn",
      "synthetic_content_only",
    ]) ||
    !Number.isSafeInteger(run.workload.turn_count) ||
    run.workload.turn_count < 1 ||
    run.workload.events_per_turn !== 4 ||
    run.workload.synthetic_content_only !== true ||
    !exactKeys(run.collector, [
      "request_count",
      "exported_span_count",
      "request_body_bytes",
      "error_count",
    ]) ||
    !exactKeys(run.measurements, [
      "elapsed_clock",
      "elapsed_start_monotonic_ns",
      "elapsed_end_monotonic_ns",
      "cpu_user_start_microseconds",
      "cpu_user_end_microseconds",
      "cpu_system_start_microseconds",
      "cpu_system_end_microseconds",
      "elapsed_seconds",
      "cpu_user_seconds",
      "cpu_system_seconds",
      "cpu_percent_one_core",
      "peak_rss_bytes",
      "rss_before_workload_bytes",
      "rss_after_operation_bytes",
      "rss_after_cleanup_bytes",
      "post_cleanup_rss_delta_bytes",
      "cleanup_evidence",
      "cleanup_verified",
    ])
  ) {
    throw new TypeError("Overhead run record does not match the exact schema.");
  }

  for (const field of [
    "request_count",
    "exported_span_count",
    "request_body_bytes",
    "error_count",
  ]) {
    if (!Number.isSafeInteger(run.collector[field]) || run.collector[field] < 0) {
      throw new TypeError(`Invalid collector count: ${field}.`);
    }
  }
  const cleanupEvidence = run.measurements.cleanup_evidence;
  const cleanupCounts = [
    "hook_registrations_remaining",
    "event_subscribers_remaining",
    "trace_locations_remaining",
    "trace_owners_remaining",
    "trace_sessions_remaining",
  ];
  if (
    !exactKeys(cleanupEvidence, [
      ...cleanupCounts,
      "cleanup_grace_elapsed",
    ]) ||
    cleanupCounts.some(
      (field) =>
        !Number.isSafeInteger(cleanupEvidence[field]) ||
        cleanupEvidence[field] < 0,
    ) ||
    typeof cleanupEvidence.cleanup_grace_elapsed !== "boolean"
  ) {
    throw new TypeError("Invalid synthetic cleanup evidence.");
  }
  if (typeof run.measurements.cleanup_verified !== "boolean") {
    throw new TypeError("cleanup_verified must be boolean.");
  }
  if (run.run_state === "completed") {
    if (
      run.measurements.elapsed_clock !== "process.hrtime.bigint" ||
      !/^\d+$/.test(run.measurements.elapsed_start_monotonic_ns) ||
      !/^\d+$/.test(run.measurements.elapsed_end_monotonic_ns)
    ) {
      throw new TypeError("Completed run must include monotonic elapsed endpoints.");
    }
    const elapsedNanoseconds =
      BigInt(run.measurements.elapsed_end_monotonic_ns) -
      BigInt(run.measurements.elapsed_start_monotonic_ns);
    if (
      elapsedNanoseconds <= 0n ||
      Math.abs(
        Number(elapsedNanoseconds) / 1e9 -
          run.measurements.elapsed_seconds,
      ) > 1e-12
    ) {
      throw new TypeError("Elapsed duration does not match its monotonic endpoints.");
    }
    for (const field of [
      "cpu_user_start_microseconds",
      "cpu_user_end_microseconds",
      "cpu_system_start_microseconds",
      "cpu_system_end_microseconds",
    ]) {
      if (
        !Number.isSafeInteger(run.measurements[field]) ||
        run.measurements[field] < 0
      ) {
        throw new TypeError(`Invalid process CPU counter: ${field}.`);
      }
    }
    if (
      run.measurements.cpu_user_end_microseconds <
        run.measurements.cpu_user_start_microseconds ||
      run.measurements.cpu_system_end_microseconds <
        run.measurements.cpu_system_start_microseconds
    ) {
      throw new TypeError("Process CPU counters must be monotonic within a run.");
    }
    const cpuUserSeconds =
      (run.measurements.cpu_user_end_microseconds -
        run.measurements.cpu_user_start_microseconds) /
      1e6;
    const cpuSystemSeconds =
      (run.measurements.cpu_system_end_microseconds -
        run.measurements.cpu_system_start_microseconds) /
      1e6;
    if (
      Math.abs(cpuUserSeconds - run.measurements.cpu_user_seconds) > 1e-12 ||
      Math.abs(cpuSystemSeconds - run.measurements.cpu_system_seconds) > 1e-12 ||
      Math.abs(
        ((cpuUserSeconds + cpuSystemSeconds) /
          run.measurements.elapsed_seconds) *
          100 -
          run.measurements.cpu_percent_one_core,
      ) > 1e-9
    ) {
      throw new TypeError("CPU measurements do not match their declared counters.");
    }
    for (const field of [
      "elapsed_seconds",
      "cpu_user_seconds",
      "cpu_system_seconds",
      "cpu_percent_one_core",
      "peak_rss_bytes",
      "rss_before_workload_bytes",
      "rss_after_operation_bytes",
      "rss_after_cleanup_bytes",
    ]) {
      if (!finiteNonNegative(run.measurements[field])) {
        throw new TypeError(`Invalid overhead measurement: ${field}.`);
      }
    }
    if (
      typeof run.measurements.post_cleanup_rss_delta_bytes !== "number" ||
      !Number.isSafeInteger(run.measurements.peak_rss_bytes) ||
      !Number.isSafeInteger(run.measurements.rss_before_workload_bytes) ||
      !Number.isSafeInteger(run.measurements.rss_after_operation_bytes) ||
      !Number.isSafeInteger(run.measurements.rss_after_cleanup_bytes) ||
      !Number.isSafeInteger(run.measurements.post_cleanup_rss_delta_bytes) ||
      cleanupEvidence.cleanup_grace_elapsed !== true ||
      cleanupCounts.some((field) => cleanupEvidence[field] !== 0) ||
      !run.measurements.cleanup_verified
    ) {
      throw new TypeError("Completed run must include verified cleanup and RSS.");
    }
  }
  return run;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function summarizeRuns(
  protocol,
  runs,
  { protocolDigest, sourceDigest } = {},
) {
  validateProtocol(protocol);
  if (!Array.isArray(runs)) throw new TypeError("runs must be an array.");
  if (
    !/^[a-f0-9]{64}$/.test(protocolDigest ?? "") ||
    !/^[a-f0-9]{64}$/.test(sourceDigest ?? "")
  ) {
    throw new TypeError("Expected protocol and measurement-source digests.");
  }
  const byRun = new Map();
  const schedule = buildSchedule(protocol);
  const scheduledByRun = new Map(schedule.map((item) => [item.run_id, item]));

  for (const run of runs) {
    validateRun(run, protocol, protocolDigest, sourceDigest);
    const planned = scheduledByRun.get(run.run_id);
    if (
      !planned ||
      run.cohort_id !== planned.cohort_id ||
      run.pair_id !== planned.pair_id ||
      run.replicate_id !== planned.replicate_id ||
      run.workload_id !== planned.workload_id ||
      run.arm !== planned.arm ||
      run.order_assignment !== planned.order_assignment ||
      run.order_position !== planned.order_position ||
      run.workload.turn_count !== planned.turn_count
    ) {
      throw new TypeError("Run identity does not match the frozen schedule.");
    }
    if (byRun.has(run.run_id)) throw new TypeError("run_id values must be unique.");
    byRun.set(run.run_id, run);
  }

  const pairs = [];
  const pairIDs = [...new Set(schedule.map((item) => item.pair_id))];
  for (const pairId of pairIDs) {
    const planned = schedule.filter((item) => item.pair_id === pairId);
    const arms = Object.fromEntries(
      planned.map((item) => [item.arm, byRun.get(item.run_id) ?? null]),
    );
    const missingArms = ["baseline", "candidate"].filter((arm) => !arms[arm]);
    const incompleteArms = ["baseline", "candidate"].filter(
      (arm) => arms[arm] && arms[arm].run_state !== "completed",
    );
    const pair = {
      pair_id: pairId,
      workload_id: planned[0].workload_id,
      replicate_id: planned[0].replicate_id,
      order_assignment: planned[0].order_assignment,
      status: "incomplete",
      missing_arms: missingArms,
      incomplete_arms: incompleteArms,
      arm_measurements: Object.fromEntries(
        ["baseline", "candidate"].map((arm) => [
          arm,
          arms[arm]?.measurements ?? null,
        ]),
      ),
      deltas: null,
      uncertainty: {
        state: "unavailable",
        reason: "small synthetic adapter cohort; no population inference",
      },
    };

    if (!missingArms.length && !incompleteArms.length) {
      pair.status = "complete_descriptive_pair";
      pair.deltas = {
        elapsed_seconds:
          arms.candidate.measurements.elapsed_seconds -
          arms.baseline.measurements.elapsed_seconds,
        cpu_percent_one_core:
          arms.candidate.measurements.cpu_percent_one_core -
          arms.baseline.measurements.cpu_percent_one_core,
        cpu_user_seconds:
          arms.candidate.measurements.cpu_user_seconds -
          arms.baseline.measurements.cpu_user_seconds,
        cpu_system_seconds:
          arms.candidate.measurements.cpu_system_seconds -
          arms.baseline.measurements.cpu_system_seconds,
        cpu_total_seconds:
          arms.candidate.measurements.cpu_user_seconds +
          arms.candidate.measurements.cpu_system_seconds -
          arms.baseline.measurements.cpu_user_seconds -
          arms.baseline.measurements.cpu_system_seconds,
        peak_rss_bytes:
          arms.candidate.measurements.peak_rss_bytes -
          arms.baseline.measurements.peak_rss_bytes,
        post_cleanup_rss_delta_bytes:
          arms.candidate.measurements.post_cleanup_rss_delta_bytes -
          arms.baseline.measurements.post_cleanup_rss_delta_bytes,
      };
    }
    pairs.push(pair);
  }

  const byWorkload = protocol.workloads.map((workload) => {
    const items = pairs.filter((item) => item.workload_id === workload.id);
    const complete = items.filter((item) => item.deltas);
    return {
      workload_id: workload.id,
      scheduled_pair_count: items.length,
      complete_pair_count: complete.length,
      incomplete_pair_count: items.length - complete.length,
      paired_delta_medians: Object.fromEntries(
        [
          "elapsed_seconds",
          "cpu_percent_one_core",
          "cpu_user_seconds",
          "cpu_system_seconds",
          "cpu_total_seconds",
          "peak_rss_bytes",
          "post_cleanup_rss_delta_bytes",
        ].map((metric) => [
          metric,
          median(complete.map((item) => item.deltas[metric])),
        ]),
      ),
      uncertainty: {
        state: "unavailable",
        reason: "synthetic repeats are descriptive and not population samples",
      },
    };
  });

  const runStateCounts = Object.fromEntries(
    ["completed", "unresolved", "censored", "aborted"].map((state) => [
      state,
      runs.filter((run) => run.run_state === state).length,
    ]),
  );
  const completePairCount = pairs.filter(
    (item) => item.status === "complete_descriptive_pair",
  ).length;
  return {
    schema_version: "aiobs.r7-synthetic-overhead-summary.v1",
    evidence_class: "derived",
    evidence_scope: "synthetic_adapter_only",
    metric_delivery_advanced: false,
    interpretation:
      "Paired adapter-only measurements using synthetic hook events and a local fake collector; not end-to-end OpenCode, production, or destination-ingestion evidence.",
    scheduled_run_count: schedule.length,
    observed_run_count: runs.length,
    missing_run_count: schedule.length - runs.length,
    missing_run_records: schedule
      .filter((item) => !byRun.has(item.run_id))
      .map((item) => ({
        ...item,
        run_state: "unavailable",
        terminal_reason: "missing_run_record",
      })),
    run_state_counts: runStateCounts,
    scheduled_pair_count: pairs.length,
    complete_pair_count: completePairCount,
    incomplete_pair_count: pairs.length - completePairCount,
    pairs,
    by_workload: byWorkload,
  };
}

async function loadProtocol() {
  const [bytes, sums] = await Promise.all([
    readFile(PROTOCOL_PATH),
    readFile(CHECKSUM_PATH, "utf8"),
  ]);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (sums !== `${digest}  protocol.json\n`) {
    throw new Error("Synthetic overhead protocol checksum mismatch.");
  }
  const protocol = validateProtocol(JSON.parse(bytes.toString("utf8")));
  return { protocol, digest };
}

async function sourceDigest() {
  const hash = createHash("sha256");
  for (const relative of SOURCE_PATHS) {
    const bytes = await readFile(join(ROOT, relative));
    hash.update(relative);
    hash.update("\0");
    hash.update(bytes);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function attributeValue(attributes, name) {
  const attribute = attributes?.find((item) => item.key === name);
  return attribute?.value?.stringValue;
}

function parseSpanCounts(raw, runPrefix) {
  const document = JSON.parse(raw.toString("utf8"));
  let count = 0;
  for (const resource of document.resourceSpans ?? []) {
    for (const scope of resource.scopeSpans ?? []) {
      for (const span of scope.spans ?? []) {
        const sessionID = attributeValue(span.attributes, "session.id");
        if (typeof sessionID === "string" && sessionID.startsWith(runPrefix)) {
          count += 1;
        }
      }
    }
  }
  return count;
}

function makeCollector(protocol) {
  const counts = new Map();
  const server = createServer((request, response) => {
    const chunks = [];
    let length = 0;
    request.on("data", (chunk) => {
      length += chunk.length;
      if (length <= protocol.limits.max_collector_request_bytes) chunks.push(chunk);
    });
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      let raw = Buffer.alloc(0);
      let error = false;
      let spanCount = 0;
      let runPrefix = null;
      try {
        if (
          request.url !== "/api/public/otel/v1/traces" ||
          request.headers.authorization !== EXPECTED_AUTH ||
          length > protocol.limits.max_collector_request_bytes ||
          ![undefined, "gzip"].includes(request.headers["content-encoding"])
        ) {
          throw new Error("invalid synthetic collector request");
        }
        raw =
          request.headers["content-encoding"] === "gzip"
            ? gunzipSync(body)
            : body;
        if (raw.length > protocol.limits.max_collector_request_bytes) {
          throw new Error("synthetic collector decoded body exceeded its limit");
        }
        const document = JSON.parse(raw.toString("utf8"));
        const spans = (document.resourceSpans ?? []).flatMap((resource) =>
          (resource.scopeSpans ?? []).flatMap((scope) => scope.spans ?? []),
        );
        const sessionIDs = spans
          .map((span) => attributeValue(span.attributes, "session.id"))
          .filter((value) => typeof value === "string");
        runPrefix = sessionIDs[0]?.split("-session-")[0] ?? null;
        if (
          !runPrefix ||
          sessionIDs.some((value) => !value.startsWith(`${runPrefix}-session-`))
        ) {
          throw new Error("synthetic session identity missing");
        }
        spanCount = parseSpanCounts(raw, `${runPrefix}-session-`);
      } catch {
        error = true;
      }
      if (runPrefix) {
        const item = counts.get(runPrefix) ?? {
          request_count: 0,
          exported_span_count: 0,
          request_body_bytes: 0,
          error_count: 0,
        };
        item.request_count += 1;
        item.exported_span_count += spanCount;
        item.request_body_bytes += raw.length;
        if (error) item.error_count += 1;
        counts.set(runPrefix, item);
      }
      response.writeHead(error ? 400 : protocol.collector.response_status, {
        "Content-Type": "application/json",
      });
      response.end(error ? "{}" : protocol.collector.response_body);
    });
    request.on("error", () => response.destroy());
  });
  return {
    counts,
    server,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function envForWorker(protocol, scheduled, endpoint, tempHome, protocolDigest) {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: tempHome,
    TMPDIR: tempHome,
    LANG: "C",
    NO_PROXY: "127.0.0.1,localhost",
    AIOBS_R7_WORKER: "1",
    AIOBS_R7_PROTOCOL_SHA256: protocolDigest,
    AIOBS_R7_COHORT_ID: scheduled.cohort_id,
    AIOBS_R7_PAIR_ID: scheduled.pair_id,
    AIOBS_R7_REPLICATE_ID: scheduled.replicate_id,
    AIOBS_R7_WORKLOAD_ID: scheduled.workload_id,
    AIOBS_R7_TURN_COUNT: String(scheduled.turn_count),
    AIOBS_R7_ARM: scheduled.arm,
    AIOBS_R7_ORDER: scheduled.order_assignment,
    AIOBS_R7_ORDER_POSITION: String(scheduled.order_position),
    AIOBS_R7_RUN_ID: scheduled.run_id,
    AIOBS_R7_COLLECTOR_URL: endpoint,
    AIOBS_R7_CLEANUP_GRACE_MS: String(
      Math.round(protocol.cleanup_grace_seconds * 1000),
    ),
  };
}

function workerRecordBase(env, protocol, protocolDigest, sourceHash) {
  const plugin = JSON.parse(
    readFileSync(join(ROOT, "integrations/opencode-global/package.json"), "utf8"),
  );
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: ROOT,
    encoding: "utf8",
  }).trim();
  return {
    schema_version: "aiobs.r7-synthetic-overhead-run.v1",
    cohort_id: env.AIOBS_R7_COHORT_ID,
    protocol_sha256: protocolDigest,
    pair_id: env.AIOBS_R7_PAIR_ID,
    replicate_id: env.AIOBS_R7_REPLICATE_ID,
    workload_id: env.AIOBS_R7_WORKLOAD_ID,
    arm: env.AIOBS_R7_ARM,
    order_assignment: env.AIOBS_R7_ORDER,
    order_position: Number(env.AIOBS_R7_ORDER_POSITION),
    run_id: env.AIOBS_R7_RUN_ID,
    run_state: "aborted",
    terminal_reason: "worker_failure",
    environment: {
      harness_version: protocol.harness_version,
      harness_commit: commit,
      measurement_source_sha256: sourceHash,
      node_version: process.version,
      platform: process.platform,
      architecture: process.arch,
      logical_cpu_count: cpus().length,
      plugin_version: plugin.dependencies["@langfuse/opencode-observability-plugin"],
      worktree_state:
        execFileSync("git", ["status", "--porcelain"], {
          cwd: ROOT,
          encoding: "utf8",
        }).trim().length === 0
          ? "clean"
          : "modified",
    },
    conditions: {
      comparison: "synthetic_adapter_disabled_vs_enabled",
      cache_condition: protocol.cache_condition,
      reset_protocol_id: protocol.reset_protocol_id,
      collector_kind: protocol.collector.kind,
      model_calls: 0,
      persistent_storage: false,
    },
    workload: {
      turn_count: Number(env.AIOBS_R7_TURN_COUNT),
      events_per_turn: 4,
      synthetic_content_only: true,
    },
    collector: {
      request_count: 0,
      exported_span_count: 0,
      request_body_bytes: 0,
      error_count: 0,
    },
    measurements: {
      elapsed_clock: null,
      elapsed_start_monotonic_ns: null,
      elapsed_end_monotonic_ns: null,
      cpu_user_start_microseconds: null,
      cpu_user_end_microseconds: null,
      cpu_system_start_microseconds: null,
      cpu_system_end_microseconds: null,
      elapsed_seconds: null,
      cpu_user_seconds: null,
      cpu_system_seconds: null,
      cpu_percent_one_core: null,
      peak_rss_bytes: null,
      rss_before_workload_bytes: null,
      rss_after_operation_bytes: null,
      rss_after_cleanup_bytes: null,
      post_cleanup_rss_delta_bytes: null,
      cleanup_evidence: {
        hook_registrations_remaining: 0,
        event_subscribers_remaining: 0,
        trace_locations_remaining: 0,
        trace_owners_remaining: 0,
        trace_sessions_remaining: 0,
        cleanup_grace_elapsed: false,
      },
      cleanup_verified: false,
    },
  };
}

function createSyntheticContext() {
  const hooks = new Map();
  const subscribers = new Set();
  const context = {
    app: { version: "synthetic-opencode-context-v1" },
    location: { directory: "/synthetic/overhead-workspace" },
    options: {},
    session: {
      hook: async (name, callback) => {
        const registrations = hooks.get(name) ?? new Set();
        registrations.add(callback);
        hooks.set(name, registrations);
        return {
          dispose: async () => registrations.delete(callback),
        };
      },
      get: async () => ({
        location: { directory: context.location.directory },
      }),
      context: async () => [],
      dispatch: async (name, input) => {
        for (const callback of hooks.get(name) ?? []) {
          await callback(input);
        }
      },
    },
    tool: {
      hook: async (name, callback) => {
        const registrations = hooks.get(name) ?? new Set();
        registrations.add(callback);
        hooks.set(name, registrations);
        return {
          dispose: async () => registrations.delete(callback),
        };
      },
    },
    event: {
      subscribe({ signal }) {
        return (async function* () {
          const subscriber = { queue: [], wake: null };
          const notify = () => {
            const wake = subscriber.wake;
            subscriber.wake = null;
            wake?.();
          };
          const onAbort = () => {
            for (const item of subscriber.queue.splice(0)) item.acknowledge();
            notify();
          };
          subscribers.add(subscriber);
          signal.addEventListener("abort", onAbort, { once: true });
          try {
            while (!signal.aborted) {
              if (!subscriber.queue.length) {
                await new Promise((resolve) => {
                  subscriber.wake = resolve;
                });
              }
              while (subscriber.queue.length && !signal.aborted) {
                const item = subscriber.queue.shift();
                yield item.event;
                item.acknowledge();
              }
            }
          } finally {
            signal.removeEventListener("abort", onAbort);
            subscribers.delete(subscriber);
          }
        })();
      },
    },
  };

  async function publish(event) {
    const targets = [...subscribers];
    if (!targets.length) return;
    let remaining = targets.length;
    await new Promise((resolve) => {
      const acknowledge = () => {
        remaining -= 1;
        if (remaining === 0) resolve();
      };
      for (const subscriber of targets) {
        subscriber.queue.push({ event, acknowledge });
        const wake = subscriber.wake;
        subscriber.wake = null;
        wake?.();
      }
    });
  }

  return { context, hooks, subscribers, publish };
}

async function waitForSubscribers(subscribers, expected) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && subscribers.size < expected) {
    await delay(1);
  }
  if (subscribers.size !== expected) {
    throw new Error("synthetic event subscribers did not initialize");
  }
}

async function runWorker() {
  const env = process.env;
  const { protocol, digest } = await loadProtocol();
  if (env.AIOBS_R7_PROTOCOL_SHA256 !== digest) {
    throw new Error("Worker protocol identity does not match its frozen input.");
  }
  const sourceHash = await sourceDigest();
  const record = workerRecordBase(env, protocol, digest, sourceHash);
  const on = env.AIOBS_R7_ARM === "candidate";
  const { context, hooks, subscribers, publish } = createSyntheticContext();
  const runtimeAbort = new AbortController();
  const runtimeSubscriber = (async () => {
    for await (const _event of context.event.subscribe({
      signal: runtimeAbort.signal,
    })) {
      // This no-op runtime consumer is identical in both comparison arms.
    }
  })();
  let cleanup;
  let operationSucceeded = false;
  try {
    await waitForSubscribers(subscribers, 1);
    if (on) delete process.env.AI_OBSERVATORY_DISABLED;
    else process.env.AI_OBSERVATORY_DISABLED = "1";

    const usageBefore = process.resourceUsage();
    const start = process.hrtime.bigint();
    cleanup = await activate(context, {
      readConfig: async () => ({
        publicKey: SYNTHETIC_PUBLIC_KEY,
        secretKey: SYNTHETIC_SECRET_KEY,
        baseUrl: env.AIOBS_R7_COLLECTOR_URL,
      }),
    });
    await waitForSubscribers(subscribers, on ? 2 : 1);
    const rssBeforeWorkload = process.memoryUsage().rss;
    const turnCount = Number(env.AIOBS_R7_TURN_COUNT);

    for (let index = 0; index < turnCount; index += 1) {
      const sessionID = `${env.AIOBS_R7_RUN_ID}-session-${index}`;
      const assistantMessageID = `${env.AIOBS_R7_RUN_ID}-message-${index}`;
      await context.session.dispatch("prompt", {
        sessionID,
        messageID: `${assistantMessageID}-user`,
        prompt: { text: `Synthetic workload turn ${index}.` },
      });
      const events = [
        ["session.step.started", {
          sessionID,
          assistantMessageID,
          agent: "synthetic-agent",
          model: { id: "synthetic-model", providerID: "synthetic-provider" },
        }],
        ["session.text.ended", {
          sessionID,
          assistantMessageID,
          text: "Synthetic response.",
        }],
        ["session.step.ended", {
          sessionID,
          assistantMessageID,
          cost: 0,
          tokens: {
            input: 3,
            output: 2,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          finish: "stop",
        }],
        ["session.execution.succeeded", { sessionID }],
      ];
      for (const [type, data] of events) {
        await publish({
          id: `${type}-${sessionID}`,
          type,
          data,
          created: Date.now(),
        });
      }
    }

    await cleanup?.();
    cleanup = undefined;
    runtimeAbort.abort();
    await runtimeSubscriber;
    const end = process.hrtime.bigint();
    const usageAfter = process.resourceUsage();
    const elapsedSeconds = Number(end - start) / 1e9;
    const cpuUserSeconds =
      (usageAfter.userCPUTime - usageBefore.userCPUTime) / 1e6;
    const cpuSystemSeconds =
      (usageAfter.systemCPUTime - usageBefore.systemCPUTime) / 1e6;
    const peakRSSBytes = usageAfter.maxRSS * 1024;
    const rssAfterOperation = process.memoryUsage().rss;
    await delay(Number(env.AIOBS_R7_CLEANUP_GRACE_MS));

    const traceMaps = [
      globalThis.aiObservatoryTraceLocations,
      globalThis.aiObservatoryTraceOwners,
      globalThis.aiObservatoryTraceTracked,
    ];
    const hookRegistrationsRemaining = [...hooks.values()].reduce(
      (total, registrations) => total + registrations.size,
      0,
    );
    const traceLocationsRemaining =
      traceMaps[0] instanceof Map ? traceMaps[0].size : 0;
    const traceOwnersRemaining =
      traceMaps[1] instanceof Map ? traceMaps[1].size : 0;
    const traceSessionsRemaining =
      traceMaps[2] instanceof Map ? traceMaps[2].size : 0;
    const cleanupEvidence = {
      hook_registrations_remaining: hookRegistrationsRemaining,
      event_subscribers_remaining: subscribers.size,
      trace_locations_remaining: traceLocationsRemaining,
      trace_owners_remaining: traceOwnersRemaining,
      trace_sessions_remaining: traceSessionsRemaining,
      cleanup_grace_elapsed: true,
    };
    const cleanupVerified =
      hookRegistrationsRemaining === 0 &&
      subscribers.size === 0 &&
      traceLocationsRemaining === 0 &&
      traceOwnersRemaining === 0 &&
      traceSessionsRemaining === 0 &&
      (on
        ? traceMaps.every((map) => map instanceof Map)
        : traceMaps.every((map) => map === undefined));
    const rssAfterCleanup = process.memoryUsage().rss;
    const counts = {
      elapsed_clock: "process.hrtime.bigint",
      elapsed_start_monotonic_ns: start.toString(),
      elapsed_end_monotonic_ns: end.toString(),
      cpu_user_start_microseconds: usageBefore.userCPUTime,
      cpu_user_end_microseconds: usageAfter.userCPUTime,
      cpu_system_start_microseconds: usageBefore.systemCPUTime,
      cpu_system_end_microseconds: usageAfter.systemCPUTime,
      elapsed_seconds: elapsedSeconds,
      cpu_user_seconds: cpuUserSeconds,
      cpu_system_seconds: cpuSystemSeconds,
      cpu_percent_one_core:
        elapsedSeconds > 0
          ? ((cpuUserSeconds + cpuSystemSeconds) / elapsedSeconds) * 100
          : null,
      peak_rss_bytes: peakRSSBytes,
      rss_before_workload_bytes: rssBeforeWorkload,
      rss_after_operation_bytes: rssAfterOperation,
      rss_after_cleanup_bytes: rssAfterCleanup,
      post_cleanup_rss_delta_bytes: rssAfterCleanup - rssBeforeWorkload,
      cleanup_evidence: cleanupEvidence,
      cleanup_verified: cleanupVerified,
    };

    record.measurements = counts;
    if (!cleanupVerified) {
      throw new Error("synthetic instrumentation cleanup was incomplete");
    }

    record.run_state = "completed";
    record.terminal_reason = null;
    record.workload.turn_count = turnCount;
    if (!Number.isSafeInteger(peakRSSBytes)) {
      throw new Error("synthetic resource sample was invalid");
    }
    operationSucceeded = true;
  } catch {
    record.run_state = "aborted";
    record.terminal_reason = "worker_failure";
  } finally {
    try {
      await cleanup?.();
    } catch {
      record.run_state = "aborted";
      record.terminal_reason = "cleanup_failure";
      record.measurements.cleanup_verified = false;
      record.measurements.cleanup_evidence.cleanup_grace_elapsed = false;
    }
    runtimeAbort.abort();
    await runtimeSubscriber.catch(() => {});
  }

  process.stdout.write(JSON.stringify(record) + "\n");
  if (!operationSucceeded) process.exitCode = 1;
}

async function spawnWorker(protocol, scheduled, endpoint, tempHome, protocolDigest) {
  const childEnv = envForWorker(
    protocol,
    scheduled,
    endpoint,
    tempHome,
    protocolDigest,
  );
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--worker"], {
      cwd: ROOT,
      env: childEnv,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const output = [];
    let timedOut = false;
    const timer = setTimeout(
      () => {
        timedOut = true;
        child.kill("SIGKILL");
      },
      protocol.limits.worker_timeout_seconds * 1000,
    );
    child.stdout.on("data", (chunk) => output.push(chunk));
    child.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        const lines = Buffer.concat(output).toString("utf8").trim().split("\n");
        const record = JSON.parse(lines.at(-1));
        if (timedOut) {
          record.run_state = "censored";
          record.terminal_reason = "worker_timeout";
        } else if (code !== 0 && record.run_state === "completed") {
          record.run_state = "aborted";
          record.terminal_reason = "worker_nonzero_exit";
        }
        resolve(record);
      } catch {
        resolve(null);
      }
    });
  });
}

async function main() {
  const { protocol, digest } = await loadProtocol();
  const sourceHash = await sourceDigest();
  const collector = makeCollector(protocol);
  const tempHome = await mkdtemp(join(tmpdir(), "aiobs-r7-overhead-"));
  const runs = [];
  try {
    const endpoint = await collector.listen();
    for (const scheduled of buildSchedule(protocol)) {
      const record = await spawnWorker(
        protocol,
        scheduled,
        endpoint,
        tempHome,
        digest,
      );
      if (!record) continue;
      const observed = collector.counts.get(record.run_id) ?? {
        request_count: 0,
        exported_span_count: 0,
        request_body_bytes: 0,
        error_count: 0,
      };
      record.collector = observed;
      if (record.run_state === "completed") {
        const expectedSpans =
          record.arm === "candidate" ? record.workload.turn_count * 2 : 0;
        const exportsMatch =
          record.arm === "candidate"
            ? observed.request_count === record.workload.turn_count &&
              observed.exported_span_count >= expectedSpans &&
              observed.request_body_bytes > 0 &&
              observed.error_count === 0
            : observed.exported_span_count === 0 &&
              observed.request_body_bytes === 0 &&
              observed.error_count === 0 &&
              observed.request_count === 0;
        if (!exportsMatch) {
          record.run_state = "unresolved";
          record.terminal_reason = "missing_source";
        }
      }
      validateRun(record, protocol, digest, sourceHash);
      runs.push(record);
    }
  } finally {
    try {
      if (collector.server.listening) await collector.close();
    } finally {
      await rm(tempHome, { recursive: true, force: false });
    }
  }

  const report = {
    schema_version: "aiobs.r7-synthetic-overhead-report.v1",
    protocol_sha256: digest,
    measurement_source_sha256: sourceHash,
    source_commit: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
    }).trim(),
    environment: {
      node_version: process.version,
      platform: process.platform,
      architecture: process.arch,
      logical_cpu_count: cpus().length,
    },
    collector: {
      kind: protocol.collector.kind,
      endpoint_scope: "127.0.0.1",
      payloads_retained: false,
      response_status: protocol.collector.response_status,
    },
    protocol,
    runs,
    summary: summarizeRuns(protocol, runs, {
      protocolDigest: digest,
      sourceDigest: sourceHash,
    }),
    caveats: [
      "Synthetic adapter context only; the OpenCode CLI and production workload are not run.",
      "The fake loopback collector acknowledges the request shape only; it does not establish Langfuse ingestion.",
      "Each arm gets a fresh process; host filesystem and OS caches are uncontrolled.",
      "RSS differences are process-level observations, not leak proof or agent attribution.",
      "Results are descriptive for this protocol and machine; uncertainty and population claims are unavailable.",
      "No production instrumentation, dashboard, real-content processing, or metric-ledger state is changed.",
    ],
  };
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}

if (process.argv[2] === "--worker") {
  await runWorker();
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch {
    process.stderr.write("Synthetic overhead benchmark failed; no result was emitted.\n");
    process.exitCode = 1;
  }
}
