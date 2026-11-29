# Overview objectives and health states

The bounded report can opt in to a JSON-only `overview` object with
`--include-overview`. This is not a browser renderer, a new API, or a write to
Langfuse. It adds no query and does not change the selected report schema or
default output.

## Overview boundary

- The banner leads with coverage, freshness and the exact report scope/window.
- Capture completeness and freshness remain `unknown`: a bounded query does
  not establish dropped/unexported data, a source watermark or a maximum
  lateness bound.
- Evidence views link to paths in the same report. Drilldowns inherit its
  window and scope; they do not issue another query or silently change filters.
- Existing observations remain source evidence, not task outcomes. Runtime
  busy-period terminal events are not paired to turns or tasks.
- Q3 acceptance, Q2 validation, T4 unexpected technical outcomes and F3
  admission-to-terminal duration remain unavailable until their contracted
  sources, cohorts and assessments exist. The report's `unknowns` table keeps
  unresolved fields explicit.
- Quality/resource comparison and issue ranking remain unavailable without a
  matched independently assessed cohort and source-backed impact/root-cause
  evidence.
- The overview reflects the current metric contract's delivery state; it does
  not promote `planned`, `implemented` or other ledger values.

## Component objective registry

The opt-in registry is versioned independently from report schemas. Its
component IDs come from the metric contract. Each objective has its own
versioned slot for a target, direction, minimum evidence coverage and minimum
sample size. These values are currently null: no objective targets or numeric
gates are invented or enabled by this task.

Metric availability, objective configuration and health state are separate:

| Condition | Health state |
| --- | --- |
| A source-backed severe failure is explicitly known | `failing`, regardless of sample or coverage |
| The observed value is missing or invalid | `unknown` |
| A value is observed but no component target is configured | `no-target` |
| A target exists but coverage/sample evidence is absent or below its gates | `unknown` |
| Both gates pass and the objective is met | `healthy` |
| Both gates pass and the objective is missed without a severe-failure signal | `degraded` |

An observed zero is still a value, not missingness or success. A component
without a target is not evaluated as healthy. A component with no source-backed
value remains `unknown` even while its objective slot reports `no-target`.
There is no universal latency threshold, aggregate health score or implicit
target.

## Declarative alert families

The JSON contains only disabled alert-family descriptions for:

- telemetry delivery gaps;
- unexpected technical outcomes;
- task/artifact/check mismatches;
- memory scope and retrieval drift;
- retained-state growth;
- benchmark regression; and
- accounted budget overrun.

Every family has `enabled: false`, `threshold: null` and `schedule: null`.
There is no automatic alerting, background refresh, recipient, side effect or
monitoring schedule.
