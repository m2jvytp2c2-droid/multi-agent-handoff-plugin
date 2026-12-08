import type {
  AgentExecutionResult,
  AgentHealthStatus,
  HandoffPayload,
  HandoffRequestEvent,
} from '../types/protocol.ts';
import type { AgentConfigEntry } from '../types/config.ts';

export type HandoffCallback = (event: HandoffRequestEvent) => void;

/**
 * Standardized Agent Adapter interface.
 * Adding a new AI (Codex, Claude Code, local Ollama, etc.) ONLY requires implementing
 * IAgentAdapter and registering it in agents.config.json — zero changes to OrchestratorBus.
 */
export interface IAgentAdapter {
  readonly id: string;
  readonly name: string;
  readonly capabilities: string[];

  healthCheck(): Promise<AgentHealthStatus>;
  execute(taskPayload: HandoffPayload): Promise<AgentExecutionResult>;
  cancel(taskId: string): Promise<void>;
  onHandoffRequest(callback: HandoffCallback): () => void;
}

export abstract class BaseAgentAdapter implements IAgentAdapter {
  public readonly id: string;
  public readonly name: string;
  public readonly capabilities: string[];
  protected readonly config: AgentConfigEntry;
  private readonly handoffCallbacks = new Set<HandoffCallback>();

  constructor(config: AgentConfigEntry) {
    this.config = config;
    this.id = config.id;
    this.name = config.name;
    this.capabilities = [...config.capabilities];
  }

  public abstract healthCheck(): Promise<AgentHealthStatus>;
  public abstract execute(taskPayload: HandoffPayload): Promise<AgentExecutionResult>;
  public abstract cancel(taskId: string): Promise<void>;

  public onHandoffRequest(callback: HandoffCallback): () => void {
    this.handoffCallbacks.add(callback);
    return () => {
      this.handoffCallbacks.delete(callback);
    };
  }

  protected emitHandoffRequest(event: HandoffRequestEvent): void {
    for (const cb of this.handoffCallbacks) {
      cb(event);
    }
  }

  /**
   * Builds a rich, structured handoff prompt for CLI/HTTP peer agents including:
   * - Original goal & workspace context
   * - Attempt history (what previous agents tried & why they failed)
   * - Explicit reverse-handoff protocol instructions (both HTTP callback and inline JSON marker)
   */
  protected buildHandoffPrompt(payload: HandoffPayload): string {
    const historySummary =
      payload.attempt_history.length === 0
        ? 'No previous attempts.'
        : payload.attempt_history
            .map((a) => {
              const errors = a.error_logs.length > 0 ? a.error_logs.join('\n  ') : 'None';
              const cmds = a.commands_executed.length > 0 ? a.commands_executed.join(', ') : 'None';
              return [
                `- Attempt #${a.attempt_index} by ${a.agent_name} (${a.agent_id}) [${a.status}]`,
                `  Steps: ${a.steps.join(' -> ') || 'N/A'}`,
                `  Commands: ${cmds}`,
                `  Failure Reason: ${a.failure_reason ?? 'N/A'}`,
                `  Error Logs:\n  ${errors}`,
              ].join('\n');
            })
            .join('\n\n');

    const callbackInstructions = payload.callback_channel
      ? [
          `Reverse Handoff Channel (if you are blocked and need to return control to Antigravity or another peer):`,
          `Option A (HTTP RPC): POST ${payload.callback_channel.url}`,
          `  Header: Authorization: Bearer ${payload.callback_channel.token}`,
          `  JSON Body: {"task_id":"${payload.task_id}","from_agent_id":"${this.id}","target_agent_id":"antigravity","reason":{"category":"reverse_escalation","summary":"<why blocked>","expected_subtask":"<what peer should do>"},"partial_output":"<intermediate results>"}`,
          `Option B (Structured Output Marker): Include the following block in your final response:`,
          `[[HANDOFF_REQUEST]]`,
          `{"target_agent_id":"antigravity","reason":{"category":"reverse_escalation","summary":"<why blocked>","expected_subtask":"<what peer should do>"},"partial_output":"<intermediate results>"}`,
          `[[/HANDOFF_REQUEST]]`,
        ].join('\n')
      : [
          `If you cannot complete the task, emit this structured block in your response:`,
          `[[HANDOFF_REQUEST]]`,
          `{"target_agent_id":"antigravity","reason":{"category":"reverse_escalation","summary":"<why blocked>","expected_subtask":"<what peer should do>"},"partial_output":"<intermediate results>"}`,
          `[[/HANDOFF_REQUEST]]`,
        ].join('\n');

    return [
      `# Multi-Agent Autonomous Handoff Task`,
      `Task ID: ${payload.task_id}`,
      `Hop: ${payload.hop_count}/${payload.max_hops}`,
      `From Agent: ${payload.source_agent_id}`,
      ``,
      `## Original User Goal`,
      payload.original_goal,
      ``,
      `## Handoff Reason & Expected Subtask`,
      `- Category: ${payload.handoff_reason.category}`,
      `- Summary: ${payload.handoff_reason.summary}`,
      `- Expected Subtask: ${payload.handoff_reason.expected_subtask}`,
      ``,
      `## Workspace Context`,
      `- Project Path: ${payload.workspace_context.project_path}`,
      `- Git Branch: ${payload.workspace_context.git_branch ?? 'N/A'}`,
      `- Relevant Files: ${payload.workspace_context.relevant_files.join(', ') || 'None'}`,
      payload.workspace_context.git_diff ? `\n### Recent Git Diff\n\`\`\`diff\n${payload.workspace_context.git_diff}\n\`\`\`` : '',
      ``,
      `## Previous Attempt History (DO NOT repeat failed approaches)`,
      historySummary,
      ``,
      `## Autonomous Collaboration Rules`,
      `1. Continue directly from the current workspace state and partial progress.`,
      `2. Do NOT ask the end user for help directly if another peer agent can solve the remaining subtask.`,
      `3. ${callbackInstructions}`,
    ]
      .filter((line) => line !== undefined)
      .join('\n');
  }

  /**
   * Parses inline [[HANDOFF_REQUEST]]...[[/HANDOFF_REQUEST]] blocks emitted by a peer agent.
   */
  protected parseInlineHandoffRequest(
    output: string,
    payload: HandoffPayload,
  ): HandoffRequestEvent | undefined {
    const match = output.match(/\[\[HANDOFF_REQUEST\]\]([\s\S]*?)\[\[\/HANDOFF_REQUEST\]\]/);
    if (!match) return undefined;

    try {
      const parsed = JSON.parse(match[1].trim()) as Partial<HandoffRequestEvent>;
      return {
        task_id: payload.task_id,
        from_agent_id: this.id,
        target_agent_id: parsed.target_agent_id ?? payload.source_agent_id,
        reason: parsed.reason ?? {
          category: 'reverse_escalation',
          summary: 'Peer agent requested reverse handoff.',
          expected_subtask: 'Review intermediate output and complete remaining steps.',
        },
        partial_output: parsed.partial_output ?? output.replace(match[0], '').trim(),
        steps_taken: parsed.steps_taken ?? [],
        commands_executed: parsed.commands_executed ?? [],
        error_logs: parsed.error_logs ?? [],
        modified_files: parsed.modified_files ?? [],
        timestamp: new Date().toISOString(),
      };
    } catch {
      return undefined;
    }
  }
}
