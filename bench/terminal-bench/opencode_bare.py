"""Ablation arm: OpenCode 2.6.4 server in the same container without Aboiteau's brief/repository plugins.

Uses the same Aboiteau control server, Stow workspace, permissions and model
accounting as the full Aboiteau arm, but inspection is disabled so the startup
brief and repository-inspection plugins are not loaded.
"""

from __future__ import annotations

from typing import override

from aboiteau import AboiteauAgent


class OpenCodeServerBareAgent(AboiteauAgent):
    ARM_NAME = "opencode-2.6.4-server-bare"

    @staticmethod
    @override
    def name() -> str:
        return "opencode-server-bare"

    @override
    def version(self) -> str:
        return "aboiteau-openCode-2.6.4-bare"
