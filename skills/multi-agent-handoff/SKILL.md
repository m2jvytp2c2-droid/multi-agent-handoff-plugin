---
name: multi-agent-handoff
description: >-
  Orchestrate bidirectional autonomous handoffs between Antigravity, DeepSeek Harness,
  and custom peer AI adapters. Use when delegating stuck tasks, inspecting live handoff
  status/audit logs, or checking peer agent health.
---

# Multi-Agent Handoff Skill

## Available MCP Tools (`multi-agent-handoff_bus`)

- `delegate_to_peer_agent`: Package the current goal, workspace path, relevant files, prior steps, and error logs into a standardized `HandoffPayload` and dispatch it through `OrchestratorBus` (with workspace locking, reverse-handoff HTTP callback, and circuit-breaker protection).
- `check_handoff_status`: Show the current executing agent (`当前执行者：... | 交接次数：x/y`), recent audit trail, and open the **Multi-Agent Handoff** side-pane status panel.
- `list_registered_agents`: Inspect all configured adapters in `agents.config.json`, their capability tags, priority, fallback chain, and live health check status.
- `consume_reverse_handoff`: Read or clear pending reverse-handoff items returned by DeepSeek Harness.

## Standard Workflow

1. When blocked or delegating a reasoning/coding subtask, call `delegate_to_peer_agent` with accurate `prior_steps` and `prior_error_logs` so the peer agent does not repeat failed attempts.
2. If the user asks "who is running right now?" or "show handoff logs", call `check_handoff_status`.
3. If a circuit breaker trips (`needs_human_intervention`), summarize the `human_report` blockers and `modified_files` for the user.
