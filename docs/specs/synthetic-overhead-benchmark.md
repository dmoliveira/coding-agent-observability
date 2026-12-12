# Synthetic OpenCode adapter-overhead benchmark

- **Owner:** `task_6297` (R7)
- **Protocol:** [`tests/fixtures/overhead-benchmark/v1/protocol.json`](../../tests/fixtures/overhead-benchmark/v1/protocol.json)
- **Runner:** [`tests/benchmark_opencode_overhead.mjs`](../../tests/benchmark_opencode_overhead.mjs)

Run the opt-in benchmark with:

```bash
make benchmark-opencode-overhead
```

The target installs and integrity-prepares the pinned
`@langfuse/opencode-observability-plugin@0.7.0`, then runs the bounded synthetic
cohort. It prints one JSON report to stdout and writes no report file. It does
not run the OpenCode CLI, contact Langfuse, use real prompts or credentials,
call a model, change production instrumentation, or advance metric delivery.

## Frozen comparison

The versioned protocol pins two synthetic workloads (10 and 50 turns), four
independent process pairs per workload, alternating baseline-first and
candidate-first order, and a fresh worker process for each arm. The baseline
uses the same synthetic event context with the adapter explicitly disabled;
the candidate enables the pinned adapter. Both process the four synthetic
events per turn. The candidate exports only to a loopback fake OTLP collector
that counts request bytes and spans and does not retain payloads. The request
body, endpoint, response, run budget, per-worker timeout, cleanup grace and
maximum workload are bounded by the protocol.

Each run records exact cohort, pair, replicate, workload, arm, order and run
identities; protocol and measurement-source SHA-256 digests; pinned plugin
version; runtime and machine metadata; cache/reset/collector conditions; and
collector counts. Protocol checksum verification is over exact file bytes.
Every arm runs in a new process, but host load and OS filesystem caches are not
controlled.

## Measurements and missingness

- `elapsed_seconds`: same-process monotonic duration from immediately before
  adapter activation through synthetic event processing, exporter flush and
  adapter/event-subscriber cleanup. Each run includes its
  `process.hrtime.bigint` start/end nanosecond values. The separate
  5.25-second retention check is outside this duration.
- `cpu_user_seconds` and `cpu_system_seconds`: process resource-usage
  start/end microsecond values and their deltas over that operation interval.
  `cpu_percent_one_core` is `(user + system) / elapsed × 100`; it is relative
  to one logical core and can exceed 100% for multi-core work. Each worker run
  ID identifies its fresh process epoch.
- `peak_rss_bytes`: worker process peak RSS, converted from Node's
  `process.resourceUsage().maxRSS` kilobytes. The report also retains RSS
  before workload, after operation, and after the cleanup grace, plus the
  post-cleanup-minus-pre-workload RSS delta. These are process-level samples,
  not leak proof.
- Cleanup evidence records remaining synthetic hook registrations, event
  subscribers, adapter-owned location/session maps, and whether the grace
  interval elapsed. A run is complete only when these checks are zero/true.

Paired effects are candidate-minus-baseline and are emitted only for exact
scheduled pairs with two completed arms. Missing run records appear in
`missing_run_records`; unresolved, censored and aborted runs remain visible.
Incomplete pairs have `deltas: null`, never an imputed zero. Per-workload
medians are descriptive summaries of this fixed synthetic cohort; for an even
number of pairs, the median is the arithmetic mean of the two middle sorted
deltas. Inferential uncertainty is unavailable; no population, causal,
task-success, coverage or production-overhead claim follows.
`metric_delivery_advanced` remains false.

## Evidence boundary

This measures the pinned adapter against a synthetic OpenCode-shaped hook
context, not the OpenCode CLI, a real agent workload, destination ingestion or
production tracing. The fake collector acknowledges locally generated request
shapes; it does not prove Langfuse accepted or retained them. The small cohort
is an integration/measurement exercise, not a representative sample. RSS
retention checks cover only the listed adapter-owned maps, hook registrations
and event subscribers; they do not establish absence of all process-level
retained state.
