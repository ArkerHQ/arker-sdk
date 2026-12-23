from __future__ import annotations

import json
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]


def test_a_request_outlives_the_longest_wait_for_a_run() -> None:
    """Every SDK's own tests hold it to this case, so one check covers them all."""
    waits = json.loads((REPO_ROOT / "tests/request-cases.json").read_text())["waits"]
    case = next(case for case in waits["cases"] if case["name"] == "the API never answers")
    limit_s = (case["ends_at"] - case["sent_at"][-1]) / 1000
    spec = json.loads((REPO_ROOT / "openapi.json").read_text())
    run = spec["components"]["schemas"]["RunRequest"]["properties"]
    assert limit_s >= run["time_to_background"]["maximum"] + 10
