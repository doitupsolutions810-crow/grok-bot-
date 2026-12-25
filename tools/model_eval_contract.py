"""Dependency-free validator for model-evaluation/1 benchmark artifacts."""
from __future__ import annotations

import math
import uuid
from datetime import datetime
from typing import Any

EVALUATION_VERSION = "model-evaluation/1"
PROTOCOLS = {"json", "native", "openai-tools", "custom"}


class ModelEvaluationError(ValueError):
    pass


def _timestamp(value: Any) -> None:
    if not isinstance(value, str) or not value or len(value) > 64:
        raise ModelEvaluationError("created_at must be an ISO-8601 timestamp")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise ModelEvaluationError("created_at must be an ISO-8601 timestamp") from None
    if parsed.tzinfo is None:
        raise ModelEvaluationError("created_at must include a timezone")


def _number(value: Any, name: str, *, minimum: float = 0, maximum: float | None = None) -> None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
        raise ModelEvaluationError(f"{name} must be a finite number")
    if value < minimum or (maximum is not None and value > maximum):
        raise ModelEvaluationError(f"{name} is outside the allowed range")


def validate_model_evaluation(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ModelEvaluationError("evaluation must be an object")
    required = ("evaluation_version", "evaluation_id", "created_at", "suite", "protocol", "models")
    missing = [key for key in required if key not in value]
    if missing:
        raise ModelEvaluationError("missing required fields: " + ", ".join(missing))
    if value["evaluation_version"] != EVALUATION_VERSION:
        raise ModelEvaluationError("unsupported evaluation_version")
    try:
        ident = value["evaluation_id"]
        if not isinstance(ident, str) or str(uuid.UUID(ident)) != ident.lower():
            raise ValueError
    except (ValueError, AttributeError):
        raise ModelEvaluationError("evaluation_id must be a canonical UUID") from None
    _timestamp(value["created_at"])
    suite = value["suite"]
    if not isinstance(suite, str) or not suite.strip() or len(suite) > 128:
        raise ModelEvaluationError("suite must be a non-empty string of at most 128 characters")
    if value["protocol"] not in PROTOCOLS:
        raise ModelEvaluationError("protocol is unsupported")
    runtime = value.get("runtime")
    if runtime is not None and (not isinstance(runtime, str) or len(runtime) > 128):
        raise ModelEvaluationError("runtime is invalid")
    hardware = value.get("hardware", {})
    if not isinstance(hardware, dict) or len(hardware) > 32:
        raise ModelEvaluationError("hardware must be an object with at most 32 fields")
    for key, item in hardware.items():
        if not isinstance(key, str) or not key:
            raise ModelEvaluationError("hardware keys must be non-empty strings")
        if item is not None and not isinstance(item, (str, int, float, bool)):
            raise ModelEvaluationError(f"hardware.{key} must be a scalar")
        if isinstance(item, float) and not math.isfinite(item):
            raise ModelEvaluationError(f"hardware.{key} must be finite")
    models = value["models"]
    if not isinstance(models, list) or len(models) > 100:
        raise ModelEvaluationError("models must be an array of at most 100 results")
    for index, model in enumerate(models):
        prefix = f"models[{index}]"
        if not isinstance(model, dict):
            raise ModelEvaluationError(f"{prefix} must be an object")
        name = model.get("model")
        if not isinstance(name, str) or not name.strip() or len(name) > 128:
            raise ModelEvaluationError(f"{prefix}.model is invalid")
        if not isinstance(model.get("available"), bool):
            raise ModelEvaluationError(f"{prefix}.available must be boolean")
        for key, max_len in (("provider", 64), ("revision", 128), ("error", 2000)):
            item = model.get(key)
            if item is not None and (not isinstance(item, str) or len(item) > max_len):
                raise ModelEvaluationError(f"{prefix}.{key} is invalid")
        if "score" in model and model["score"] is not None:
            _number(model["score"], f"{prefix}.score", maximum=100)
        if "duration_s" in model and model["duration_s"] is not None:
            _number(model["duration_s"], f"{prefix}.duration_s")
        latency = model.get("latency_ms")
        if latency is not None:
            if not isinstance(latency, dict) or set(latency) - {"p50", "p95"}:
                raise ModelEvaluationError(f"{prefix}.latency_ms is invalid")
            for key, item in latency.items():
                _number(item, f"{prefix}.latency_ms.{key}")
        stages = model.get("stages", {})
        if not isinstance(stages, dict):
            raise ModelEvaluationError(f"{prefix}.stages must be an object")
    return value
