"""Code-owned native dashboards for recorded OpenCode and project observations."""

from __future__ import annotations

from typing import Any


def options(column: str, *values: str) -> dict[str, Any]:
    return {
        "column": column,
        "type": "stringOptions",
        "operator": "any of",
        "value": list(values),
    }


TURN = [
    options("name", "opencode.turn"),
    options("type", "AGENT"),
    {"column": "isRootObservation", "type": "boolean", "operator": "=", "value": True},
]
GENERATION = [
    options("name", "opencode.generation", "opencode.generation.failed"),
    options("type", "GENERATION"),
]
TOOL = [options("type", "TOOL")]
ERROR = options("level", "ERROR")
RUNTIME_ENVIRONMENT = "ai-observatory-opencode-events"
RUNTIME = [options("type", "EVENT"), options("environment", RUNTIME_ENVIRONMENT)]
INTERRUPTED = [
    f"aiobs.execution.interrupted.{reason}"
    for reason in ("user", "shutdown", "superseded", "inactivity", "unknown")
]
PERMISSION_ASK = "aiobs.permission.asked"
PERMISSION_REPLIES = [
    f"aiobs.permission.replied.{reply}"
    for reply in ("once", "always", "reject", "unknown")
]
COMPACTION = {
    action: [
        f"aiobs.compaction.{action}.{reason}"
        for reason in ("auto", "manual", "unknown")
    ]
    for action in ("started", "ended", "failed")
}


def widget(
    name: str,
    description: str,
    filters: list[dict[str, Any]],
    measure: str = "count",
    agg: str = "count",
    dimension: str | tuple[str, ...] | None = None,
    chart: str = "NUMBER",
) -> dict[str, Any]:
    config: dict[str, Any] = {"type": chart}
    if chart in {"HORIZONTAL_BAR", "PIVOT_TABLE"}:
        config["row_limit"] = 20
    dimension_fields = (dimension,) if isinstance(dimension, str) else dimension or ()
    return {
        "name": name,
        "description": description,
        "view": "observations",
        "dimensions": [{"field": field} for field in dimension_fields],
        "metrics": [{"measure": measure, "agg": agg}],
        "filters": filters,
        "chartType": chart,
        "chartConfig": config,
    }


def definitions() -> dict[str, dict[str, Any]]:
    """Names, measures and caveats are deliberately editable in code."""
    return {
        "runtime": {
            "name": "AI Observatory — OpenCode runtime events",
            "description": (
                "Optional structural capture records session busy-period and compaction events. "
                "A successful busy period is not a successful task; disabled or disconnected capture means unknown coverage."
            ),
            "widgets": {
                "started": widget(
                    "Recorded busy periods started",
                    "Events from opt-in capture only; missing events and historical data are unknown.",
                    [*RUNTIME, options("name", "aiobs.execution.started")],
                ),
                "succeeded": widget(
                    "Recorded busy periods succeeded",
                    "OpenCode execution drained successfully; this is not task or prompt success.",
                    [*RUNTIME, options("name", "aiobs.execution.succeeded")],
                ),
                "failed": widget(
                    "Recorded busy periods failed",
                    "Execution lifecycle failures, not necessarily the number of failed tasks.",
                    [*RUNTIME, options("name", "aiobs.execution.failed")],
                ),
                "interrupted": widget(
                    "Recorded busy periods interrupted",
                    "Counts may be incomplete; interrupted periods are not task failures.",
                    [*RUNTIME, options("name", *INTERRUPTED)],
                ),
                "interrupted_reason": widget(
                    "Recorded interruption reasons",
                    "Only enumerated runtime reasons; unreported or lost events remain unknown.",
                    [*RUNTIME, options("name", *INTERRUPTED)],
                    dimension="name",
                    chart="HORIZONTAL_BAR",
                ),
                "compaction_started": widget(
                    "Recorded compactions started",
                    "Compaction events after opt-in; zero does not establish complete coverage.",
                    [*RUNTIME, options("name", *COMPACTION["started"])],
                ),
                "compaction_ended": widget(
                    "Recorded compactions completed",
                    "Runtime completion only; does not assess summary quality or timing.",
                    [*RUNTIME, options("name", *COMPACTION["ended"])],
                ),
                "compaction_failed": widget(
                    "Recorded compactions failed",
                    "Structural failures only; error text is not captured by this plugin.",
                    [*RUNTIME, options("name", *COMPACTION["failed"])],
                ),
                "compaction_input_tokens": widget(
                    "Reported compaction input tokens",
                    "Compaction event usage only; missing usage is unknown. Do not combine blindly with generation tokens.",
                    [
                        *RUNTIME,
                        options("name", *COMPACTION["ended"], *COMPACTION["failed"]),
                    ],
                    "inputTokens",
                    "sum",
                ),
                "compaction_output_tokens": widget(
                    "Reported compaction output tokens",
                    "Compaction event usage only; missing usage is unknown. Do not combine blindly with generation tokens.",
                    [
                        *RUNTIME,
                        options("name", *COMPACTION["ended"], *COMPACTION["failed"]),
                    ],
                    "outputTokens",
                    "sum",
                ),
                "permission_asked": widget(
                    "Recorded permission requests",
                    "Ask events only; capture may be incomplete. See the structural report for matched wait durations.",
                    [*RUNTIME, options("name", PERMISSION_ASK)],
                ),
                "permission_replies": widget(
                    "Recorded permission replies",
                    "Replies may have no observed ask; approval is not task success.",
                    [*RUNTIME, options("name", *PERMISSION_REPLIES)],
                    dimension="name",
                    chart="HORIZONTAL_BAR",
                ),
                "outcome_trend": widget(
                    "Recorded busy-period outcomes over time",
                    "End events by category; no per-prompt attribution or task-success inference.",
                    [
                        *RUNTIME,
                        options(
                            "name",
                            "aiobs.execution.succeeded",
                            "aiobs.execution.failed",
                            *INTERRUPTED,
                        ),
                    ],
                    dimension="name",
                    chart="BAR_TIME_SERIES",
                ),
            },
        },
        "operations": {
            "name": "AI Observatory — OpenCode operations",
            "description": (
                "Recorded OpenCode root turns and model observations. An ended or non-error turn "
                "is not proof of task success. Missing or unexported data is not shown."
            ),
            "widgets": {
                "turns": widget(
                    "Root prompt turns",
                    "Recorded logical-root OpenCode turns; not unique tasks.",
                    TURN,
                ),
                "turn_errors": widget(
                    "Root turns marked error",
                    "Explicit ERROR level only; non-error does not mean success.",
                    [*TURN, ERROR],
                ),
                "turn_p50": widget(
                    "Root turn duration p50",
                    "Elapsed turn duration; includes any waiting.",
                    TURN,
                    "latency",
                    "p50",
                ),
                "turn_p95": widget(
                    "Root turn duration p95",
                    "Elapsed turn duration; interpret with root turn count.",
                    TURN,
                    "latency",
                    "p95",
                ),
                "generations": widget(
                    "OpenCode model observations",
                    "Model steps, including child sessions; not requests or tasks.",
                    GENERATION,
                ),
                "generation_errors": widget(
                    "Model observations marked error",
                    "Explicit generation errors, including recovered attempts.",
                    [*GENERATION, ERROR],
                ),
                "generation_p50": widget(
                    "Model observation duration p50",
                    "Elapsed generation duration across observed OpenCode model steps.",
                    GENERATION,
                    "latency",
                    "p50",
                ),
                "generation_p95": widget(
                    "Model observation duration p95",
                    "Elapsed generation duration across observed OpenCode model steps; compare with count.",
                    GENERATION,
                    "latency",
                    "p95",
                ),
                "retries": widget(
                    "Recorded model retries",
                    "Retry events exported by the OpenCode plugin; missing events are unknown.",
                    [
                        options("name", "opencode.generation.retry"),
                        options("type", "EVENT"),
                    ],
                ),
                "generation_tokens": widget(
                    "Reported generation tokens",
                    "Reported total tokens only; missing usage is unknown and provider semantics vary.",
                    GENERATION,
                    "totalTokens",
                    "sum",
                ),
                "turn_level_distribution": widget(
                    "Recorded root-turn level mix",
                    "Observed Langfuse levels only; DEFAULT is not proof of task success and missing levels are unknown.",
                    TURN,
                    dimension="level",
                    chart="PIE",
                ),
                "turn_trend": widget(
                    "Root turns over time",
                    "Recorded turns by start time, not completed tasks.",
                    TURN,
                    chart="LINE_TIME_SERIES",
                ),
                "turn_latency_trend": widget(
                    "Root turn duration p95 over time",
                    "Elapsed turn duration by start-time bucket; percentiles are less stable with few observations.",
                    TURN,
                    "latency",
                    "p95",
                    chart="LINE_TIME_SERIES",
                ),
                "turn_error_trend": widget(
                    "Root turns explicitly marked error over time",
                    "Recorded ERROR levels by turn start time; this is not a task-failure rate.",
                    [*TURN, ERROR],
                    chart="BAR_TIME_SERIES",
                ),
                "generation_error_trend": widget(
                    "Model observations marked error over time",
                    "Explicit generation ERROR levels by start time, including recovered attempts.",
                    [*GENERATION, ERROR],
                    chart="BAR_TIME_SERIES",
                ),
                "generation_trend": widget(
                    "Model observations over time",
                    "OpenCode generation observations by start time.",
                    GENERATION,
                    chart="LINE_TIME_SERIES",
                ),
                "generation_latency_trend": widget(
                    "Model observation duration p95 over time",
                    "Elapsed generation duration by start-time bucket; percentiles are less stable with few observations.",
                    GENERATION,
                    "latency",
                    "p95",
                    chart="LINE_TIME_SERIES",
                ),
            },
        },
        "performance": {
            "name": "AI Observatory — Models and project tools",
            "description": (
                "OpenCode model observations plus project-wide TOOL observations. Reported token "
                "categories may overlap; tools can come from other integrations, and counts and "
                "elapsed duration are not measures of correctness."
            ),
            "widgets": {
                "model_calls": widget(
                    "OpenCode model observations by model",
                    "Observed generation count by the source-provided model; names may be missing and generation purpose is not available here.",
                    GENERATION,
                    dimension="providedModelName",
                    chart="HORIZONTAL_BAR",
                ),
                "model_p95": widget(
                    "OpenCode model duration p95 by model",
                    "Generation elapsed duration; compare with model observation counts.",
                    GENERATION,
                    "latency",
                    "p95",
                    "providedModelName",
                    "HORIZONTAL_BAR",
                ),
                "model_p50": widget(
                    "OpenCode model duration p50 by model",
                    "Generation elapsed duration; compare with model observation counts.",
                    GENERATION,
                    "latency",
                    "p50",
                    "providedModelName",
                    "HORIZONTAL_BAR",
                ),
                "model_errors": widget(
                    "OpenCode model observations marked error by model",
                    "Explicit generation ERROR levels only; not a failure rate or root cause.",
                    [*GENERATION, ERROR],
                    dimension="providedModelName",
                    chart="HORIZONTAL_BAR",
                ),
                "model_tokens": widget(
                    "OpenCode reported tokens by model",
                    "Sum of reported generation totals; availability and provider semantics vary.",
                    GENERATION,
                    "totalTokens",
                    "sum",
                    "providedModelName",
                    "HORIZONTAL_BAR",
                ),
                "tokens_trend": widget(
                    "OpenCode reported tokens over time",
                    "Reported generation total tokens; missing usage is not a measured zero.",
                    GENERATION,
                    "totalTokens",
                    "sum",
                    chart="LINE_TIME_SERIES",
                ),
                "model_input_tokens": widget(
                    "OpenCode reported input tokens by model",
                    "Langfuse sums usage-detail keys containing 'input'; provider keys may overlap. This aggregate does not show usage coverage or a share of total tokens.",
                    GENERATION,
                    "inputTokens",
                    "sum",
                    "providedModelName",
                    "HORIZONTAL_BAR",
                ),
                "model_output_tokens": widget(
                    "OpenCode reported output tokens by model",
                    "Langfuse sums usage-detail keys containing 'output'; provider keys may overlap. This aggregate does not show usage coverage or a share of total tokens.",
                    GENERATION,
                    "outputTokens",
                    "sum",
                    "providedModelName",
                    "HORIZONTAL_BAR",
                ),
                "input_tokens_trend": widget(
                    "OpenCode reported input tokens over time",
                    "Langfuse input-category sums by generation start time; provider keys may overlap and usage coverage is not shown here.",
                    GENERATION,
                    "inputTokens",
                    "sum",
                    chart="LINE_TIME_SERIES",
                ),
                "output_tokens_trend": widget(
                    "OpenCode reported output tokens over time",
                    "Langfuse output-category sums by generation start time; provider keys may overlap and usage coverage is not shown here.",
                    GENERATION,
                    "outputTokens",
                    "sum",
                    chart="LINE_TIME_SERIES",
                ),
                "usage_categories_by_model": widget(
                    "OpenCode usage-detail categories by model",
                    "Up to 20 raw Langfuse usage-detail key/model pairs; additional pairs may be omitted by the cap. Categories may overlap and are not coverage. Do not add these values to each other or to input, output, or total token sums.",
                    GENERATION,
                    "usageByType",
                    "sum",
                    ("usageType", "providedModelName"),
                    "PIVOT_TABLE",
                ),
                "model_cost": widget(
                    "OpenCode totalCost by model",
                    "Native totalCost source measure only; its reported-versus-inferred provenance, currency and coverage are unresolved. It is not billing and may be missing.",
                    GENERATION,
                    "totalCost",
                    "sum",
                    "providedModelName",
                    "HORIZONTAL_BAR",
                ),
                "cost_trend": widget(
                    "OpenCode totalCost over time",
                    "Native totalCost source measure by start time; reported-versus-inferred provenance, currency and coverage are unresolved. It is not billing and may be missing.",
                    GENERATION,
                    "totalCost",
                    "sum",
                    chart="LINE_TIME_SERIES",
                ),
                "tools": widget(
                    "Project-wide tool observations",
                    "Recorded TOOL observations in this Langfuse project, including other integrations; this is not a configured-tool inventory or a capture-completeness measure.",
                    TOOL,
                ),
                "tool_names": widget(
                    "Project-wide tool calls by name",
                    "Top 20 project TOOL names by count; other integrations are included. This chart omits names beyond its row cap; use the authenticated Langfuse Observations table to search the project-wide long tail.",
                    TOOL,
                    dimension="name",
                    chart="HORIZONTAL_BAR",
                ),
                "tool_errors": widget(
                    "Project-wide tools marked error",
                    "Top 20 project TOOL names with an explicit ERROR level; this is an observed lower bound, not a failure rate, and tool-level failures may be unmarked. Other integrations are included; use the authenticated Langfuse Observations table to search names beyond the row cap.",
                    [*TOOL, ERROR],
                    dimension="name",
                    chart="HORIZONTAL_BAR",
                ),
                "tool_p50": widget(
                    "Project-wide tool duration p50",
                    "Top 20 project TOOL names by elapsed-duration p50; includes other integrations. The native chart omits names beyond its row cap; use the authenticated Langfuse Observations table for project-wide search. Duration is elapsed wall time, not active work.",
                    TOOL,
                    "latency",
                    "p50",
                    "name",
                    "HORIZONTAL_BAR",
                ),
                "tool_p95": widget(
                    "Project-wide tool duration p95",
                    "Top 20 project TOOL names by elapsed-duration p95; compare with per-tool counts. Other integrations are included; the native chart omits names beyond its row cap. Use the authenticated Langfuse Observations table for project-wide search.",
                    TOOL,
                    "latency",
                    "p95",
                    "name",
                    "HORIZONTAL_BAR",
                ),
                "tool_error_trend": widget(
                    "Project-wide tools marked error over time",
                    "Explicit TOOL ERROR levels by start time; includes other project integrations and may undercount failures.",
                    [*TOOL, ERROR],
                    chart="BAR_TIME_SERIES",
                ),
                "tool_trend": widget(
                    "Project-wide tools over time",
                    "TOOL observations across the Langfuse project, not only OpenCode.",
                    TOOL,
                    chart="LINE_TIME_SERIES",
                ),
            },
        },
    }
