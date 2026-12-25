import sys
import unittest
import uuid
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from model_eval_contract import ModelEvaluationError, validate_model_evaluation


def sample():
    return {
        "evaluation_version": "model-evaluation/1",
        "evaluation_id": str(uuid.uuid4()),
        "created_at": datetime.now(timezone.utc).isoformat(),
        "suite": "avrone-agent-orchestration",
        "protocol": "native",
        "runtime": "ollama",
        "hardware": {"os": "Linux", "architecture": "x86_64", "python": "3.12"},
        "models": [
            {"model": "qwen2.5:3b", "provider": "ollama", "revision": None,
             "available": True, "score": 91.5, "duration_s": 23.4,
             "stages": {"actions_tool": {"pts": 30}, "squad": {"pts": 35}}},
            {"model": "missing:1b", "provider": "ollama", "revision": None,
             "available": False, "score": None, "error": "pull failed"},
        ],
    }


class ModelEvaluationContractTests(unittest.TestCase):
    def test_valid_complete_and_unavailable_model_results(self):
        value = sample()
        self.assertIs(validate_model_evaluation(value), value)

    def test_rejects_unknown_contract_version(self):
        value = sample()
        value["evaluation_version"] = "model-evaluation/2"
        with self.assertRaises(ModelEvaluationError):
            validate_model_evaluation(value)

    def test_rejects_bad_identity_timestamp_protocol(self):
        for field, bad in (("evaluation_id", "not-a-uuid"),
                           ("created_at", "yesterday"),
                           ("protocol", "mystery")):
            value = sample()
            value[field] = bad
            with self.subTest(field=field), self.assertRaises(ModelEvaluationError):
                validate_model_evaluation(value)

    def test_rejects_nonfinite_or_out_of_range_scores(self):
        for score in (-1, 101, float("nan"), float("inf"), True):
            value = sample()
            value["models"][0]["score"] = score
            with self.subTest(score=score), self.assertRaises(ModelEvaluationError):
                validate_model_evaluation(value)

    def test_rejects_model_without_availability_and_oversized_error(self):
        value = sample()
        del value["models"][0]["available"]
        with self.assertRaises(ModelEvaluationError):
            validate_model_evaluation(value)
        value = sample()
        value["models"][0]["error"] = "x" * 2001
        with self.assertRaises(ModelEvaluationError):
            validate_model_evaluation(value)


if __name__ == "__main__":
    unittest.main()
