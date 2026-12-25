#!/usr/bin/env python3
"""Validate a model-evaluation/1 benchmark artifact before publishing it."""
from __future__ import annotations

import argparse
import json
from pathlib import Path

from model_eval_contract import ModelEvaluationError, validate_model_evaluation


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--path", default="bench_results.json")
    args = parser.parse_args()
    try:
        with Path(args.path).open(encoding="utf-8") as handle:
            value = json.load(handle)
        validate_model_evaluation(value)
    except (OSError, json.JSONDecodeError, ModelEvaluationError) as error:
        parser.exit(1, f"invalid model evaluation: {error}\n")
    print(f"valid model-evaluation/1: {value['evaluation_id']} ({len(value['models'])} model result(s))")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
