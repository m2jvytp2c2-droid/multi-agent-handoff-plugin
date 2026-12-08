import fs from 'node:fs';
import path from 'node:path';
import { BaseAgentAdapter } from './base-adapter.ts';
import type { AgentConfigEntry } from '../types/config.ts';
import type {
  AgentExecutionResult,
  AgentHealthStatus,
  HandoffPayload,
} from '../types/protocol.ts';

export type AntigravityExecutorFn = (payload: HandoffPayload) => Promise<AgentExecutionResult>;

/**
 * Antigravity native adapter.
 * - Supports an injectable in-process handler (used in tests or direct programmatic orchestration)
 * - In MCP/Plugin runtime mode, when a peer agent (e.g. DeepSeek Harness) hands a task BACK to
 *   Antigravity, this adapter persists the reverse-handoff context into the reverse queue and
 *   returns a structured continuation package so the active Antigravity session seamlessly resumes
 *   without interrupting the user.
 */
export class AntigravityAdapter extends BaseAgentAdapter {
  private customExecutor?: AntigravityExecutorFn;
  private readonly reverseQueuePath: string;
  private readonly cancelledTasks = new Set<string>();

  constructor(config: AgentConfigEntry, dataDir: string, customExecutor?: AntigravityExecutorFn) {
    super(config);
    this.customExecutor = customExecutor;
    const queueFile = config.mcp?.reverse_queue_file ?? 'antigravity-reverse-queue.json';
    this.reverseQueuePath = path.isAbsolute(queueFile) ? queueFile : path.join(dataDir, queueFile);
  }

  public setExecutor(executor: AntigravityExecutorFn): void {
    this.customExecutor = executor;
  }

  public async healthCheck(): Promise<AgentHealthStatus> {
    const start = Date.now();
    return {
      agent_id: this.id,
      healthy: this.config.enabled,
      latency_ms: Date.now() - start,
      transport: this.config.transport,
      details: 'Antigravity native MCP & lifecycle hook adapter ready.',
      checked_at: new Date().toISOString(),
    };
  }

  public async execute(taskPayload: HandoffPayload): Promise<AgentExecutionResult> {
    const startedAt = Date.now();
    this.cancelledTasks.delete(taskPayload.task_id);

    if (this.customExecutor) {
      const result = await this.customExecutor(taskPayload);
      if (this.cancelledTasks.has(taskPayload.task_id)) {
        return {
          status: 'cancelled',
          agent_id: this.id,
          output: '',
          steps: result.steps,
          commands_executed: result.commands_executed,
          error_logs: ['Cancelled by orchestrator'],
          duration_ms: Date.now() - startedAt,
        };
      }
      if (result.status === 'handoff_requested' && result.handoff_request) {
        this.emitHandoffRequest(result.handoff_request);
      }
      return result;
    }

    // Native Antigravity continuation mode:
    // Record reverse handoff payload so the active Antigravity turn receives all intermediate
    // artifacts from DeepSeek Harness and completes the remaining subtask.
    fs.mkdirSync(path.dirname(this.reverseQueuePath), { recursive: true });
    const existing = this.readReverseQueue();
    existing.push({
      received_at: new Date().toISOString(),
      payload: taskPayload,
    });
    fs.writeFileSync(this.reverseQueuePath, JSON.stringify(existing, null, 2), 'utf8');

    const latestAttempt = taskPayload.attempt_history[taskPayload.attempt_history.length - 1];
    const summary = [
      `[Reverse Handoff Received by Antigravity]`,
      `Task ID: ${taskPayload.task_id} (Hop ${taskPayload.hop_count}/${taskPayload.max_hops})`,
      `From: ${taskPayload.source_agent_id}`,
      `Reason: ${taskPayload.handoff_reason.summary}`,
      `Expected Subtask for Antigravity: ${taskPayload.handoff_reason.expected_subtask}`,
      latestAttempt?.partial_output ? `Intermediate Output:\n${latestAttempt.partial_output}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    return {
      status: 'completed',
      agent_id: this.id,
      output: summary,
      steps: ['Accepted reverse handoff from peer agent', 'Queued continuation context for active Antigravity turn'],
      commands_executed: [],
      error_logs: [],
      modified_files: taskPayload.workspace_context.modified_files ?? [],
      duration_ms: Date.now() - startedAt,
    };
  }

  public async cancel(taskId: string): Promise<void> {
    this.cancelledTasks.add(taskId);
  }

  public readReverseQueue(): Array<{ received_at: string; payload: HandoffPayload }> {
    try {
      if (!fs.existsSync(this.reverseQueuePath)) return [];
      return JSON.parse(fs.readFileSync(this.reverseQueuePath, 'utf8')) as Array<{
        received_at: string;
        payload: HandoffPayload;
      }>;
    } catch {
      return [];
    }
  }

  public clearReverseQueue(taskId?: string): void {
    if (!fs.existsSync(this.reverseQueuePath)) return;
    if (!taskId) {
      fs.writeFileSync(this.reverseQueuePath, '[]', 'utf8');
      return;
    }
    const filtered = this.readReverseQueue().filter((item) => item.payload.task_id !== taskId);
    fs.writeFileSync(this.reverseQueuePath, JSON.stringify(filtered, null, 2), 'utf8');
  }
}
