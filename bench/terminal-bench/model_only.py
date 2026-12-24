"""Harbor agent: one direct model ask with no tools, loop, or environment access.

This is the control arm for issue #1101. It sends the task instruction verbatim to
the configured chat-completions model and records the response. It never executes
a command or writes a file inside the task environment, so the task verifier scores
the model's raw answer; failures are expected and are the point of the control.
"""

from __future__ import annotations

import asyncio
import json
import os
import urllib.error
import urllib.request
from pathlib import Path
from typing import override

from harbor.agents.agent_auth_resolution import ModelConnectionSpec, ProviderAccess
from harbor.agents.base import BaseAgent
from harbor.agents.capabilities import AgentCapabilities
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext, ModelUsage
from harbor.models.model_api_format import ModelApiFormat


class ModelOnlyAgent(BaseAgent):
    capabilities = AgentCapabilities(base_url=True)
    MODEL_CONNECTION = ModelConnectionSpec(
        agent_provider_access=ProviderAccess(
            api_key_candidate_names=["OPENAI_API_KEY"],
            base_url_candidate_names=["OPENAI_BASE_URL", "OPENAI_API_BASE"],
        ),
        supported_api_formats=[ModelApiFormat.OPENAI_CHAT_COMPLETIONS],
    )

    @staticmethod
    @override
    def name() -> str:
        return "model-only"

    @override
    def version(self) -> str:
        return "1.0.0"

    @override
    async def setup(self, environment: BaseEnvironment) -> None:
        return None

    def _model_id(self) -> str:
        if not self.model_name:
            raise ValueError("--model is required for model-only")
        provider, separator, model_id = self.model_name.partition("/")
        return model_id if separator else provider

    def _endpoint(self) -> str:
        base = (
            self._base_url
            or os.environ.get("OPENAI_BASE_URL")
            or os.environ.get("OPENAI_API_BASE")
            or "https://api.openai.com/v1"
        )
        return base.rstrip("/") + "/chat/completions"

    def _ask(self, instruction: str, timeout_sec: float) -> dict:
        api_key = (
            self.model_connection.env.get("OPENAI_API_KEY")
            or os.environ.get("OPENAI_API_KEY")
            or os.environ.get("OPENROUTER_API_KEY")
            or os.environ.get("MODEL_API_KEY")
        )
        if not api_key:
            raise ValueError("OPENAI_API_KEY is required for model-only")
        body = json.dumps(
            {
                "model": self._model_id(),
                "messages": [{"role": "user", "content": instruction}],
            }
        ).encode()
        request = urllib.request.Request(
            self._endpoint(),
            data=body,
            method="POST",
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
                "Accept": "application/json",
                "User-Agent": "opencode-benchmark/1.0",
            },
        )
        with urllib.request.urlopen(request, timeout=timeout_sec) as response:
            return json.loads(response.read().decode())

    @override
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        timeout_sec = float(os.environ.get("MODEL_ONLY_TIMEOUT_SEC", "600"))
        try:
            payload = await asyncio.to_thread(self._ask, instruction, timeout_sec)
        except urllib.error.HTTPError as error:
            detail = error.read(2048).decode(errors="replace")
            raise RuntimeError(
                f"model-only request failed with HTTP {error.code}: {detail}"
            ) from error

        self.logs_dir.mkdir(parents=True, exist_ok=True)
        (self.logs_dir / "model-only-response.json").write_text(
            json.dumps(payload, indent=2) + "\n"
        )
        choices = payload.get("choices") or []
        message = (choices[0].get("message") or {}) if choices else {}
        content = message.get("content")
        if isinstance(content, list):
            content = "\n".join(
                part.get("text", "")
                for part in content
                if isinstance(part, dict) and part.get("type") == "text"
            )
        (self.logs_dir / "model-only-output.txt").write_text(
            content if isinstance(content, str) else json.dumps(content)
        )

        usage = payload.get("usage") or {}
        input_tokens = usage.get("prompt_tokens")
        output_tokens = usage.get("completion_tokens")
        cached = (usage.get("prompt_tokens_details") or {}).get("cached_tokens")
        context.n_input_tokens = input_tokens
        context.n_output_tokens = output_tokens
        context.n_cache_tokens = cached if isinstance(cached, int) else None
        context.model_usage = {
            self.model_name or self._model_id(): ModelUsage(
                n_input_tokens=input_tokens or 0,
                n_cache_tokens=cached or 0,
                n_output_tokens=output_tokens or 0,
            )
        }
        context.metadata = {
            "arm": "model-only",
            "model": self.model_name,
            "finish_reason": (choices[0].get("finish_reason") if choices else None),
            "tool_calls": None,
            "environment_actions": 0,
        }
