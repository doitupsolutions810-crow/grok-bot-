#!/usr/bin/env python3
"""Manually promote a validated model-evaluation/1 artifact for opt-in routing."""
from __future__ import annotations

import argparse
import json
import os
import tempfile
from pathlib import Path

from model_eval_contract import ModelEvaluationError, validate_model_evaluation


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", default="bench_results.json")
    parser.add_argument(
        "--destination",
        default=str(Path(os.getenv("DATA_DIR", "/app/data")) / "model-evaluations" / "latest.json"),
    )
    args = parser.parse_args()
    source = Path(args.source)
    destination = Path(args.destination)
    try:
        with source.open(encoding="utf-8") as handle:
            evaluation = json.load(handle)
        validate_model_evaluation(evaluation)
        if evaluation.get("suite") != "avrone-agent-orchestration":
            raise ModelEvaluationError("evaluation suite is not approved for router recommendations")
        if not any(
            isinstance(row, dict) and row.get("available") is True
            and isinstance(row.get("score"), (int, float))
            and not isinstance(row.get("score"), bool)
            for row in evaluation["models"]
        ):
            raise ModelEvaluationError("evaluation has no available scored models")
        destination.parent.mkdir(parents=True, exist_ok=True)
        fd, temporary = tempfile.mkstemp(prefix=".model-evaluation-", dir=destination.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(evaluation, handle, indent=2, ensure_ascii=False, allow_nan=False)
                handle.write("\n")
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, destination)
        finally:
            try:
                os.unlink(temporary)
            except FileNotFoundError:
                pass
    except (OSError, json.JSONDecodeError, ModelEvaluationError) as error:
        parser.exit(1, f"model evaluation was not promoted: {error}\n")
    print(f"promoted model-evaluation/1 {evaluation['evaluation_id']} to {destination}")
    print("Routing remains unchanged unless MODEL_ROUTER_POLICY=benchmark-score is explicitly enabled.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
