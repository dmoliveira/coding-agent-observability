"""Opt-in overview metadata for the bounded structural report."""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

METRIC_CONTRACT_PATH = (
    Path(__file__).resolve().parents[2]
    / "docs"
    / "specs"
    / "harness-metric-contracts.json"
)
METRIC_CONTRACT_SCHEMA = "aiobs.metric-contract.v1.2"
OVERVIEW_SCHEMA = "aiobs.overview.v1"
OBJECTIVE_REGISTRY_SCHEMA = "aiobs.component-objectives.v1"
HEALTH_POLICY_SCHEMA = "aiobs.component-health.v1"
ALERT_PLAN_SCHEMA = "aiobs.declarative-alert-plan.v1"
MAX_METRIC_CONTRACT_BYTES = 4 * 1024 * 1024
HEALTH_STATES = ("healthy", "degraded", "failing", "unknown", "no-target")
HEALTH_CARD_FAMILIES = ("Q3", "Q2", "T4", "F3")

ALERT_FAMILIES = (
    {
        "id": "telemetry_delivery_gaps",
        "name": "Telemetry delivery gaps",
        "required_evidence": (
            "Compatible producer receipt, queue admission/drop, emission, "
            "acknowledgement and confirmed-ingestion counters with explicit epochs."
        ),
    },
    {
        "id": "technical_breaches",
        "name": "Unexpected technical outcomes",
        "required_evidence": (
            "A closed eligible attempt cohort and source-backed classified technical outcomes."
        ),
    },
    {
        "id": "artifact_mismatch",
        "name": "Task, artifact and check mismatch",
        "required_evidence": (
            "Explicit task, immutable artifact revision and check identities linked to that revision."
        ),
    },
    {
        "id": "memory_scope",
        "name": "Memory scope and retrieval drift",
        "required_evidence": (
            "Source-backed retrieval/use identities and an independently assessed scope contract."
        ),
    },
    {
        "id": "retained_state_growth",
        "name": "Retained-state growth",
        "required_evidence": (
            "Versioned retained-state measurements with a declared source, unit and cohort."
        ),
    },
    {
        "id": "benchmark_regression",
        "name": "Benchmark regression",
        "required_evidence": (
            "A controlled, versioned benchmark cohort with declared scoring and uncertainty."
        ),
    },
    {
        "id": "accounted_budget_overrun",
        "name": "Accounted budget overrun",
        "required_evidence": (
            "Complete cohort resource accounting, compatible units and an explicitly configured budget."
        ),
    },
)


def _finite_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def evaluate_health(
    value: Any,
    objective: dict[str, Any] | None,
    *,
    coverage: Any,
    sample_size: Any,
    severe_failure: bool = False,
) -> str:
    """Evaluate one component only when its value, target and evidence gates exist."""
    if severe_failure is True:
        return "failing"
    if not _finite_number(value):
        return "unknown"
    if objective is None:
        return "no-target"
    if not isinstance(objective, dict):
        return "unknown"
    if objective.get("target") is None:
        return "no-target"

    target = objective.get("target")
    minimum_coverage = objective.get("minimum_coverage")
    minimum_sample_size = objective.get("minimum_sample_size")
    direction = objective.get("direction")
    if (
        not _finite_number(target)
        or not _finite_number(coverage)
        or not 0 <= coverage <= 1
        or isinstance(sample_size, bool)
        or not isinstance(sample_size, int)
        or sample_size < 0
        or not _finite_number(minimum_coverage)
        or not 0 <= minimum_coverage <= 1
        or isinstance(minimum_sample_size, bool)
        or not isinstance(minimum_sample_size, int)
        or minimum_sample_size < 0
        or direction not in ("at_least", "at_most")
    ):
        return "unknown"
    if coverage < minimum_coverage or sample_size < minimum_sample_size:
        return "unknown"

    meets_target = value >= target if direction == "at_least" else value <= target
    return "healthy" if meets_target else "degraded"


def _load_health_families() -> list[dict[str, Any]]:
    try:
        with METRIC_CONTRACT_PATH.open("rb") as source:
            raw_contract = source.read(MAX_METRIC_CONTRACT_BYTES + 1)
        if len(raw_contract) > MAX_METRIC_CONTRACT_BYTES:
            raise ValueError("Metric contract exceeds the overview read budget.")
        contract = json.loads(raw_contract)
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(
            "Cannot read the versioned metric contract for the overview."
        ) from exc
    if (
        not isinstance(contract, dict)
        or contract.get("schema_version") != METRIC_CONTRACT_SCHEMA
        or not isinstance(contract.get("families"), list)
    ):
        raise ValueError("Unsupported or invalid metric contract for the overview.")

    by_id = {
        family.get("id"): family
        for family in contract["families"]
        if isinstance(family, dict) and isinstance(family.get("id"), str)
    }
    result = []
    for family_id in HEALTH_CARD_FAMILIES:
        family = by_id.get(family_id)
        if (
            family is None
            or not isinstance(family.get("definition"), str)
            or not isinstance(family.get("readiness"), str)
            or not isinstance(family.get("components"), list)
            or not family["components"]
        ):
            raise ValueError(f"Metric contract is missing overview family {family_id}.")
        result.append(family)
    return result


def _objective(metric_id: str) -> dict[str, Any]:
    return {
        "id": f"objective:{metric_id}",
        "version": "1.0",
        "metric_id": metric_id,
        "target": None,
        "direction": None,
        "minimum_coverage": None,
        "minimum_sample_size": None,
        "state": "no-target",
        "reason": (
            "No component-specific target, minimum coverage or minimum sample "
            "gate is configured."
        ),
    }


def _component_cards(
    family: dict[str, Any],
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    objectives = []
    components = []
    for component in family["components"]:
        if not isinstance(component, dict) or not isinstance(component.get("id"), str):
            raise TypeError(
                f"Metric contract has an invalid component in {family['id']}."
            )
        metric_id = component["id"]
        delivery_state = component.get("delivery_state")
        if not isinstance(delivery_state, str):
            raise TypeError(f"Metric contract has no delivery state for {metric_id}.")

        if delivery_state == "planned":
            reason = component.get("source_requirement")
        elif delivery_state == "explicitly-unavailable-with-reason":
            reason = component.get("delivery_reason")
        else:
            reason = (
                "This bounded report does not include a source-backed metric "
                "instance for this component."
            )
        if not isinstance(reason, str) or not reason.strip():
            raise ValueError(
                f"Metric contract has no explicit availability reason for {metric_id}."
            )

        objective = _objective(metric_id)
        objectives.append(objective)
        components.append(
            {
                "metric_id": metric_id,
                "name": component.get("name"),
                "availability": "unavailable",
                "availability_reason": reason,
                "value": None,
                "health_state": evaluate_health(
                    None,
                    objective,
                    coverage=None,
                    sample_size=None,
                ),
                "objective_id": objective["id"],
                "objective_state": objective["state"],
                "readiness": family["readiness"],
                "delivery_state": delivery_state,
            }
        )

    card = {
        "family_id": family["id"],
        "definition": family["definition"],
        "availability": "unavailable",
        "health_state": "unknown",
        "reason": (
            "The bounded report has no compatible source-backed cohort and metric "
            "instance for this family."
        ),
        "components": components,
    }
    return card, objectives


def build_overview(report: dict[str, Any]) -> dict[str, Any]:
    """Build an opt-in metadata envelope without re-querying or joining evidence."""
    window = report.get("window")
    coverage = report.get("coverage")
    if not isinstance(window, dict) or not isinstance(coverage, dict):
        raise TypeError("The overview requires a bounded report window and coverage.")

    freshness_reason = (
        "computed_at records report time only; no source watermark or maximum "
        "lateness bound is available."
    )
    capture_reason = (
        "The bounded scan counts observations returned by the source; dropped, "
        "in-flight, unexported and otherwise uncaptured data are not measured."
    )
    banner = {
        "coverage": {
            "state": "unknown",
            "observations_scanned": coverage.get("observations_scanned"),
            "capture_completeness": "unknown",
            "reason": capture_reason,
        },
        "freshness": {
            "state": "unknown",
            "computed_at": report.get("computed_at"),
            "source_watermark": None,
            "reason": freshness_reason,
        },
        "scope": dict(window),
    }

    evidence_views = [
        {
            "id": "root_turn_activity",
            "report_paths": [
                "root_turns",
                "start_time_populations.populations.root_turns",
            ],
            "availability": "reported_in_parent_report",
            "interpretation": "Observed root turns are prompts, not unique completed tasks.",
        },
        {
            "id": "linked_generation_activity",
            "report_paths": [
                "linked_generations",
                "start_time_populations.populations.generations",
            ],
            "availability": "reported_in_parent_report",
            "interpretation": (
                "Observed generation and token fields retain source meaning; "
                "token categories may overlap and are not a task outcome."
            ),
        },
        {
            "id": "linked_tool_activity",
            "report_paths": [
                "linked_tools",
                "start_time_populations.populations.linked_tools",
            ],
            "availability": "reported_in_parent_report",
            "interpretation": (
                "Only observed tools linked by returned ancestry are included; "
                "the emitting integration and complete capture are unknown."
            ),
        },
        {
            "id": "runtime_busy_period_events",
            "report_paths": [
                "runtime_events.busy_periods",
                "start_time_populations.populations.runtime_events",
            ],
            "availability": "reported_in_parent_report",
            "interpretation": (
                "Session busy-period event categories are not paired to prompts "
                "or tasks and do not establish task success."
            ),
        },
    ]

    objectives = []
    health_cards = []
    for family in _load_health_families():
        card, family_objectives = _component_cards(family)
        health_cards.append(card)
        objectives.extend(family_objectives)

    report_unknowns = report.get("unknown", {})
    if not isinstance(report_unknowns, dict):
        report_unknowns = {}
    unknowns = [
        {
            "subject": name,
            "state": "unknown",
            "reason": reason,
        }
        for name, reason in sorted(report_unknowns.items())
        if isinstance(name, str) and isinstance(reason, str)
    ]
    unknowns.extend(
        [
            {
                "subject": "capture_completeness",
                "state": "unknown",
                "reason": capture_reason,
            },
            {
                "subject": "source_freshness",
                "state": "unknown",
                "reason": freshness_reason,
            },
        ]
    )
    unknowns.extend(
        {
            "subject": component["metric_id"],
            "state": "unavailable",
            "reason": component["availability_reason"],
        }
        for card in health_cards
        for component in card["components"]
    )

    return {
        "banner": banner,
        "schema_version": OVERVIEW_SCHEMA,
        "filter_context": {
            "source": report.get("source"),
            "window": dict(window),
            "scope": window.get("scope"),
            "preserved_on_drilldown": True,
            "additional_filters_applied": [],
            "drilldown_note": (
                "Follow report_paths in this same bounded report; no new query or "
                "filter change is performed."
            ),
        },
        "evidence_views": evidence_views,
        "outcome_trends": {
            "availability": "unavailable",
            "task_outcomes": "unavailable",
            "observed_runtime_series_paths": [
                "start_time_populations.populations.runtime_events.by_day_utc",
                "runtime_events.busy_periods.terminal_categories",
            ],
            "reason": (
                "Runtime events describe session busy periods, not a classified "
                "task-outcome cohort; they are not joined to turns or tasks."
            ),
        },
        "quality_resource_tradeoff": {
            "availability": "unavailable",
            "report_paths_with_observed_resource_fields": [
                "linked_generations.reported_tokens",
            ],
            "reason": (
                "No matched independently assessed quality cohort is available. "
                "Provider cost provenance, currency and coverage are unresolved."
            ),
        },
        "issue_ranking": {
            "availability": "unavailable",
            "reason": (
                "The report has no evidenced issue-impact ranking or source-backed "
                "root-cause classification; explicit errors are only observed lower bounds."
            ),
        },
        "health_policy": {
            "schema_version": HEALTH_POLICY_SCHEMA,
            "states": list(HEALTH_STATES),
            "rules": [
                "A known explicit severe failure is failing regardless of sample or coverage.",
                "A missing or invalid value is unknown.",
                "A reported value without a configured component target is no-target.",
                "A configured target with absent or insufficient sample/coverage gates is unknown.",
                "After both gates pass, a met objective is healthy and a missed objective is degraded.",
            ],
            "coverage_unit": "ratio from 0 through 1",
            "sample_unit": "eligible independent observations as declared by that component",
            "no_universal_score": True,
        },
        "objective_registry": {
            "schema_version": OBJECTIVE_REGISTRY_SCHEMA,
            "version": "1.0",
            "targets_configured": 0,
            "thresholds_enabled": False,
            "objectives": objectives,
        },
        "health_cards": health_cards,
        "unknowns": unknowns,
        "alert_plan": {
            "schema_version": ALERT_PLAN_SCHEMA,
            "mode": "declarative_only",
            "enabled": False,
            "automatic": False,
            "thresholds_enabled": False,
            "schedules_enabled": False,
            "families": [
                {
                    **family,
                    "enabled": False,
                    "threshold": None,
                    "schedule": None,
                }
                for family in ALERT_FAMILIES
            ],
        },
    }
