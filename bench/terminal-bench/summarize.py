#!/usr/bin/env python3
"""Summarize Harbor trial results from one or more job directories."""

from __future__ import annotations

import json
import sys
from pathlib import Path


def trial_rows(job_dir: Path) -> list[dict]:
    rows = []
    for result_path in sorted(job_dir.glob("*/result.json")):
        data = json.loads(result_path.read_text())
        reward = None
        verifier = data.get("verifier_result") or {}
        rewards = verifier.get("rewards") if isinstance(verifier, dict) else None
        if isinstance(rewards, dict) and "reward" in rewards:
            reward = rewards["reward"]
        agent = data.get("agent_result") or {}
        exception = data.get("exception_info") or {}

        def duration_section(name: str) -> float | None:
            section = data.get(name) or {}
            started = section.get("started_at")
            finished = section.get("finished_at")
            if not started or not finished:
                return None
            from datetime import datetime

            parse = lambda value: datetime.fromisoformat(value.replace("Z", "+00:00"))
            return round((parse(finished) - parse(started)).total_seconds(), 1)

        rows.append(
            {
                "job": job_dir.name,
                "task": data.get("task_name"),
                "trial": data.get("trial_name"),
                "task_checksum": data.get("task_checksum"),
                "reward": reward,
                "exception": exception.get("exception_type"),
                "exception_message": (exception.get("exception_message") or "")[:300],
                "agent": (data.get("agent_info") or {}).get("name"),
                "agent_version": (data.get("agent_info") or {}).get("version"),
                "model": ((data.get("agent_info") or {}).get("model_info") or {}).get("name"),
                "n_input_tokens": agent.get("n_input_tokens"),
                "n_cache_tokens": agent.get("n_cache_tokens"),
                "n_output_tokens": agent.get("n_output_tokens"),
                "cost_usd": agent.get("cost_usd"),
                "started_at": data.get("started_at"),
                "finished_at": data.get("finished_at"),
                "environment_setup_s": duration_section("environment_setup"),
                "agent_setup_s": duration_section("agent_setup"),
                "agent_execution_s": duration_section("agent_execution"),
                "verifier_s": duration_section("verifier"),
            }
        )
    return rows


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit("usage: summarize.py <job-dir>...")
    rows = []
    for arg in sys.argv[1:]:
        rows.extend(trial_rows(Path(arg)))
    print(json.dumps(rows, indent=2))


if __name__ == "__main__":
    main()
