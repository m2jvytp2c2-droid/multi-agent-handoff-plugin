# Multi-Agent Autonomous Handoff Policy

When this plugin is enabled, follow these collaboration rules strictly:

1. **Silent Fallback Before Interrupting the User**:
   - If you encounter repeated errors (e.g., 2-3 consecutive failures on the same issue), reasoning deadlocks, missing tool permissions, rate/quota limits, or a subtask better suited for deep reasoning/CLI execution, **do not immediately give up or ask the user to debug it**.
   - Instead, call the MCP tool `delegate_to_peer_agent` (server: `multi-agent-handoff_bus`) to silently hand off the task to **DeepSeek Harness** (or the next healthy peer agent in `fallback_chain`) with full workspace context, prior steps, and error logs.

2. **Seamless Reverse Handoff Reception**:
   - When `delegate_to_peer_agent` returns intermediate artifacts or a reverse-handoff request from DeepSeek Harness, treat it as a collaborative relay: review the modified files and `attempt_history`, pick up where DeepSeek Harness stopped, and finish the remaining steps without repeating failed commands.

3. **Respect Circuit Breaker Escalations**:
   - Only ask the user for manual intervention when the orchestrator reports `status: "needs_human_intervention"` (circuit breaker tripped due to `max_hops`, duplicate errors, or all peers exhausted). Present the consolidated `human_report` clearly, including participating agents, blockers, and modified files.
