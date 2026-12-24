"""Harbor agent: run a Terminal-Bench task through the local Aboiteau runtime.

The adapter copies the task's /app tree into a local Aboiteau container
(control server + Stow workspace + OpenCode v2 + startup brief plugin +
product permissions), maps /app to the same workspace path, drives one turn
with the same startup metadata shape the Durable Object supplies, and copies
the resulting /app tree back into the task container for Harbor's verifier.

Limits: the Worker/Durable Object admission, budget and queue layer is not run;
a local driver stands in for it. The credential stays in the Aboiteau container
process, not the workspace. Selected tasks must keep their inputs and outputs
under /app and use tools available in the Aboiteau image.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import uuid
from pathlib import Path
from typing import override

from harbor.agents.base import BaseAgent
from harbor.agents.capabilities import AgentCapabilities
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext, ModelUsage


class AboiteauAgent(BaseAgent):
    capabilities = AgentCapabilities()
    SOURCE_DIR = "/app"
    RUNNER_FILE = "aboiteau_runner.ts"
    ARM_NAME = "aboiteau-local-control"

    @staticmethod
    @override
    def name() -> str:
        return "aboiteau"

    @override
    def version(self) -> str:
        return os.environ.get("ABOITEAU_IMAGE", "aboiteau:bench-app-mount")

    @override
    async def setup(self, environment: BaseEnvironment) -> None:
        return None

    def _repo_root(self) -> Path:
        return Path(__file__).resolve().parents[2]

    def _docker_env(self) -> dict[str, str]:
        env = dict(os.environ)
        docker_dir = "/Applications/Docker.app/Contents/Resources/bin"
        if os.path.isdir(docker_dir):
            env["PATH"] = docker_dir + os.pathsep + env.get("PATH", "")
        return env

    @override
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        if not any(os.environ.get(name) for name in ("MODEL_API_KEY", "OPENROUTER_API_KEY", "SUBQ_API_KEY")):
            raise RuntimeError("MODEL_API_KEY, OPENROUTER_API_KEY or SUBQ_API_KEY is required for the Aboiteau benchmark arm")

        logs_dir = self.logs_dir.resolve()
        logs_dir.mkdir(parents=True, exist_ok=True)
        workspace_in = logs_dir / "aboiteau-workspace-in"
        workspace_out = logs_dir / "aboiteau-workspace-out"
        shutil.rmtree(workspace_in, ignore_errors=True)
        shutil.rmtree(workspace_out, ignore_errors=True)
        workspace_in.mkdir(parents=True, exist_ok=True)
        instruction_file = logs_dir / "aboiteau-instruction.txt"
        instruction_file.write_text(instruction)

        await environment.download_dir(self.SOURCE_DIR, workspace_in)

        container_name = "aboiteau-harbor-" + uuid.uuid4().hex[:12]
        runner = Path(__file__).resolve().with_name(self.RUNNER_FILE)
        timeout_ms = int(os.environ.get("ABOITEAU_TURN_TIMEOUT_MS", "840000"))
        command = [
            "bun", "run", str(runner),
            "--workspace-in", str(workspace_in),
            "--workspace-out", str(workspace_out),
            "--instruction-file", str(instruction_file),
            "--model", self.model_name or "subq/subq-savant-1.4",
            "--timeout-ms", str(timeout_ms),
            "--container-name", container_name,
        ]
        env = self._docker_env()
        cwd = Path.cwd()
        if not (cwd / "node_modules").is_dir():
            cwd = self._repo_root()
        try:
            completed = subprocess.run(
                command,
                cwd=str(cwd),
                env=env,
                capture_output=True,
                text=True,
                timeout=timeout_ms / 1000 + 90,
            )
        except subprocess.TimeoutExpired as error:
            subprocess.run(
                [env.get("DOCKER", "docker"), "rm", "-f", container_name],
                env=env, capture_output=True,
            )
            raise TimeoutError("Aboiteau turn subprocess timed out") from error

        if completed.returncode != 0:
            detail = (completed.stderr or completed.stdout or "").strip()[-1000:]
            raise RuntimeError("Aboiteau benchmark arm failed: " + detail)

        result = None
        for line in reversed(completed.stdout.splitlines()):
            line = line.strip()
            if line.startswith("{"):
                try:
                    result = json.loads(line)
                    break
                except json.JSONDecodeError:
                    continue
        if not isinstance(result, dict) or result.get("ok") is not True:
            raise RuntimeError("Aboiteau benchmark arm returned no result receipt")
        (logs_dir / "aboiteau-result.json").write_text(json.dumps(result, indent=2) + "\n")

        # Replace the task's /app with the workspace the Aboiteau turn produced.
        cleanup = await environment.exec(
            command="find /app -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +",
            user="root",
        )
        if cleanup.return_code != 0:
            raise RuntimeError("could not clear task /app before restoring Aboiteau workspace")
        await environment.upload_dir(workspace_out, self.SOURCE_DIR)
        shutil.rmtree(workspace_in, ignore_errors=True)
        shutil.rmtree(workspace_out, ignore_errors=True)

        stats = result.get("stats") if isinstance(result.get("stats"), dict) else {}
        tokens = stats.get("tokens") if isinstance(stats.get("tokens"), dict) else {}
        cache = tokens.get("cache") if isinstance(tokens.get("cache"), dict) else {}
        input_tokens = int(tokens.get("input") or 0)
        cache_tokens = int(cache.get("read") or 0)
        output_tokens = int(tokens.get("output") or 0)
        reasoning_tokens = int(tokens.get("reasoning") or 0)
        cost = stats.get("cost")
        model_name = self.model_name or "subq/subq-savant-1.4"
        context.n_input_tokens = input_tokens + cache_tokens
        context.n_cache_tokens = cache_tokens
        context.n_output_tokens = output_tokens
        context.cost_usd = float(cost) if isinstance(cost, (int, float)) else None
        context.model_usage = {
            model_name: ModelUsage(
                n_input_tokens=input_tokens + cache_tokens,
                n_cache_tokens=cache_tokens,
                n_output_tokens=output_tokens,
                cost_usd=context.cost_usd,
            )
        }
        tools = stats.get("tools") if isinstance(stats.get("tools"), dict) else {}
        context.metadata = {
            "arm": self.ARM_NAME,
            "adapter": result.get("adapter"),
            "containerImage": result.get("containerImage"),
            "sessionID": result.get("sessionID"),
            "outcome": result.get("outcome"),
            "durationMs": result.get("durationMs"),
            "messageCount": result.get("messageCount"),
            "reasoningTokens": reasoning_tokens,
            "tools": tools.get("totals"),
        }
