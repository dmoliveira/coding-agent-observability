import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildSchedule,
  summarizeRuns,
  validateProtocol,
} from "../../../tests/benchmark_opencode_overhead.mjs";

const protocol = JSON.parse(
  readFileSync(
    new URL(
      "../../../tests/fixtures/overhead-benchmark/v1/protocol.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const protocolDigest = "c".repeat(64);
const sourceDigest = "b".repeat(64);

function makeRun(scheduled, overrides = {}) {
  const baseline = scheduled.arm === "baseline";
  return {
    schema_version: "aiobs.r7-synthetic-overhead-run.v1",
    cohort_id: scheduled.cohort_id,
    protocol_sha256: protocolDigest,
    pair_id: scheduled.pair_id,
    replicate_id: scheduled.replicate_id,
    workload_id: scheduled.workload_id,
    arm: scheduled.arm,
    order_assignment: scheduled.order_assignment,
    order_position: scheduled.order_position,
    run_id: scheduled.run_id,
    run_state: "completed",
    terminal_reason: null,
    environment: {
      harness_version: protocol.harness_version,
      harness_commit: "a".repeat(40),
      measurement_source_sha256: sourceDigest,
      node_version: "v22.0.0",
      platform: "darwin",
      architecture: "arm64",
      logical_cpu_count: 8,
      plugin_version: "0.7.0",
      worktree_state: "modified",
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
      turn_count: scheduled.turn_count,
      events_per_turn: 4,
      synthetic_content_only: true,
    },
    collector: {
      request_count: baseline ? 0 : 1,
      exported_span_count: baseline ? 0 : scheduled.turn_count * 2,
      request_body_bytes: baseline ? 0 : 256,
      error_count: 0,
    },
    measurements: {
      elapsed_clock: "process.hrtime.bigint",
      elapsed_start_monotonic_ns: "1000000000",
      elapsed_end_monotonic_ns: baseline ? "2000000000" : "2200000000",
      cpu_user_start_microseconds: 1000,
      cpu_user_end_microseconds: baseline ? 201000 : 301000,
      cpu_system_start_microseconds: 1000,
      cpu_system_end_microseconds: baseline ? 101000 : 151000,
      elapsed_seconds: baseline ? 1 : 1.2,
      cpu_user_seconds: baseline ? 0.2 : 0.3,
      cpu_system_seconds: baseline ? 0.1 : 0.15,
      cpu_percent_one_core: baseline ? 30 : 37.5,
      peak_rss_bytes: baseline ? 1000 : 1200,
      rss_before_workload_bytes: baseline ? 900 : 1000,
      rss_after_operation_bytes: baseline ? 950 : 1100,
      rss_after_cleanup_bytes: baseline ? 940 : 1010,
      post_cleanup_rss_delta_bytes: baseline ? 40 : 10,
      cleanup_evidence: {
        hook_registrations_remaining: 0,
        event_subscribers_remaining: 0,
        trace_locations_remaining: 0,
        trace_owners_remaining: 0,
        trace_sessions_remaining: 0,
        cleanup_grace_elapsed: true,
      },
      cleanup_verified: true,
    },
    ...overrides,
  };
}

function summarize(runs) {
  return summarizeRuns(protocol, runs, { protocolDigest, sourceDigest });
}

test("protocol is bounded and run schedule counterbalances arm order", () => {
  validateProtocol(protocol);
  const schedule = buildSchedule(protocol);
  assert.equal(schedule.length, 16);
  assert.equal(
    schedule.filter((item) => item.order_assignment === "baseline_first").length,
    8,
  );
  assert.equal(
    schedule.filter((item) => item.order_assignment === "candidate_first").length,
    8,
  );
  assert.throws(
    () => validateProtocol({ ...protocol, limits: { ...protocol.limits, max_runs: 1 } }),
    /budget/,
  );
  assert.throws(
    () => validateProtocol({ ...protocol, unreviewed_option: true }),
    /protocol/,
  );
});

test("missing and aborted arms remain incomplete instead of becoming zero", () => {
  const schedule = buildSchedule(protocol);
  const baseline = makeRun(schedule[0]);
  const summary = summarize([baseline]);
  assert.equal(summary.scheduled_run_count, 16);
  assert.equal(summary.observed_run_count, 1);
  assert.equal(summary.missing_run_count, 15);
  assert.equal(summary.missing_run_records.length, 15);
  assert.equal(summary.complete_pair_count, 0);
  assert.equal(summary.pairs[0].missing_arms[0], "candidate");
  assert.equal(summary.pairs[0].deltas, null);
  assert.equal(
    summary.by_workload[0].paired_delta_medians.elapsed_seconds,
    null,
  );

  const aborted = makeRun(schedule[1], {
    run_state: "aborted",
    terminal_reason: "worker_failure",
    measurements: {
      ...makeRun(schedule[1]).measurements,
      cleanup_verified: false,
    },
  });
  const abortedSummary = summarize([baseline, aborted]);
  assert.equal(abortedSummary.pairs[0].missing_arms.length, 0);
  assert.deepEqual(abortedSummary.pairs[0].incomplete_arms, ["candidate"]);
  assert.equal(
    abortedSummary.pairs[0].arm_measurements.candidate.elapsed_seconds,
    1.2,
  );
  assert.equal(abortedSummary.pairs[0].deltas, null);
  assert.throws(
    () =>
      summarize([
        baseline,
        makeRun(schedule[1], {
          run_state: "aborted",
          terminal_reason: "worker_failure",
          measurements: {
            ...makeRun(schedule[1]).measurements,
            cleanup_evidence: {},
          },
        }),
      ]),
    /cleanup evidence/,
  );
});

test("complete pairs use exact scheduled identity and candidate-minus-baseline deltas", () => {
  const schedule = buildSchedule(protocol);
  const pair = schedule.slice(0, 2).map((item) => makeRun(item));
  const summary = summarize(pair);
  assert.equal(summary.complete_pair_count, 1);
  assert.equal(summary.pairs[0].status, "complete_descriptive_pair");
  assert.ok(Math.abs(summary.pairs[0].deltas.elapsed_seconds - 0.2) < 1e-12);
  assert.ok(Math.abs(summary.pairs[0].deltas.cpu_total_seconds - 0.15) < 1e-12);
  assert.equal(summary.pairs[0].deltas.peak_rss_bytes, 200);
  assert.equal(summary.pairs[0].deltas.post_cleanup_rss_delta_bytes, -30);
  assert.equal(summary.pairs[0].uncertainty.state, "unavailable");

  const wrongIdentity = makeRun(schedule[1], {
    pair_id: "r7-other-pair",
  });
  assert.throws(() => summarize([pair[0], wrongIdentity]), /frozen schedule/);
  assert.throws(
    () => summarize([makeRun(schedule[0], { private_payload: "not allowed" })]),
    /exact schema/,
  );
  assert.throws(
    () =>
      summarize([
        makeRun(schedule[0], {
          measurements: {
            ...makeRun(schedule[0]).measurements,
            elapsed_end_monotonic_ns: "1999999999",
          },
        }),
      ]),
    /monotonic endpoints/,
  );
});
