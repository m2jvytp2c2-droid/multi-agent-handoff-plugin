import crypto from 'node:crypto';
import type { AgentsConfig } from '../types/config.ts';
import type {
  AgentExecutionResult,
  AttemptRecord,
  HandoffPayload,
  HandoffReason,
  HandoffRequestEvent,
  OrchestrationResult,
  WorkspaceContext,
} from '../types/protocol.ts';
import type { IAgentAdapter } from '../adapters/base-adapter.ts';
import { AdapterRegistry } from './adapter-registry.ts';
import { AuditLogger } from './audit-logger.ts';
import { HandoffCallbackServer } from './callback-server.ts';
import { CircuitBreaker } from './circuit-breaker.ts';
import { WorkspaceLockManager } from './workspace-lock.ts';

export interface StartTaskInput {
  task_id?: string;
  original_goal: string;
  project_path: string;
  relevant_files?: string[];
  source_agent_id?: string;
  target_agent_id?: string;
  handoff_reason?: HandoffReason;
  initial_attempt_history?: AttemptRecord[];
  max_hops?: number;
  metadata?: Record<string, unknown>;
}

/**
 * Unified Orchestrator Bus.
 * Coordinates bidirectional autonomous handoffs across Antigravity, DeepSeek Harness,
 * and any future IAgentAdapter without coupling to any specific AI implementation.
 */
export class OrchestratorBus {
  public readonly config: AgentsConfig;
  public readonly registry: AdapterRegistry;
  public readonly auditLogger: AuditLogger;
  public readonly workspaceLock: WorkspaceLockManager;
  public readonly callbackServer: HandoffCallbackServer;
  private readonly activeAdapters = new Map<string, IAgentAdapter>();

  constructor(config: AgentsConfig, registry?: AdapterRegistry) {
    this.config = config;
    this.registry = registry ?? new AdapterRegistry();
    if (!registry) {
      this.registry.loadFromConfig(config);
    }
    this.auditLogger = new AuditLogger(config.observability);
    this.workspaceLock = new WorkspaceLockManager(config.workspace_lock);
    this.callbackServer = new HandoffCallbackServer();
  }

  public async cancelTask(taskId: string): Promise<void> {
    const adapter = this.activeAdapters.get(taskId);
    if (adapter) {
      await adapter.cancel(taskId);
      this.activeAdapters.delete(taskId);
    }
  }

  public async shutdown(): Promise<void> {
    await this.callbackServer.stop();
  }

  /**
   * Executes a task with autonomous bidirectional handoff and circuit-breaker protection.
   */
  public async orchestrate(input: StartTaskInput): Promise<OrchestrationResult> {
    const startedAt = Date.now();
    const taskId = input.task_id ?? `task-${crypto.randomUUID().slice(0, 8)}`;
    const maxHops = input.max_hops ?? this.config.circuit_breaker.max_hops;
    const circuitBreaker = new CircuitBreaker({
      ...this.config.circuit_breaker,
      max_hops: maxHops,
    });

    const callbackChannel = await this.callbackServer.start();
    const initialSnapshot = this.workspaceLock.captureWorkspaceSnapshot(
      input.project_path,
      input.relevant_files ?? [],
    );

    const payload: HandoffPayload = {
      task_id: taskId,
      original_goal: input.original_goal,
      workspace_context: initialSnapshot,
      attempt_history: [...(input.initial_attempt_history ?? [])],
      handoff_reason: input.handoff_reason ?? {
        category: 'subtask_delegation',
        summary: 'Initial task dispatch via OrchestratorBus.',
        expected_subtask: input.original_goal,
      },
      hop_count: 0,
      max_hops: maxHops,
      source_agent_id: input.source_agent_id ?? this.config.default_primary_agent,
      target_agent_id: input.target_agent_id,
      metadata: input.metadata,
      callback_channel: callbackChannel,
    };

    const allModifiedFiles = new Set<string>(initialSnapshot.modified_files ?? []);

    this.auditLogger.updateLiveState({
      status: 'running',
      task_id: taskId,
      original_goal: input.original_goal,
      hop_count: 0,
      max_hops: maxHops,
      last_handoff_reason: payload.handoff_reason.summary,
    });

    this.auditLogger.append({
      timestamp: new Date().toISOString(),
      task_id: taskId,
      event_type: 'task_started',
      from_agent: payload.source_agent_id,
      to_agent: payload.target_agent_id,
      hop_count: 0,
      max_hops: maxHops,
      summary: `Started orchestration for goal: ${input.original_goal.slice(0, 120)}`,
    });

    // Resolve first executing agent
    let currentAgent = await this.selectNextAgent({
      preferredAgentId: input.target_agent_id,
      excludeAgentId: input.target_agent_id ? undefined : undefined,
      requiredCapabilities: payload.handoff_reason.required_capabilities,
    });

    if (!currentAgent) {
      const report = circuitBreaker.buildHumanInterventionReport(
        payload,
        'No enabled and healthy AI agent adapter is available to start this task.',
        Array.from(allModifiedFiles),
      );
      this.auditLogger.updateLiveState({ status: 'needs_human_intervention' });
      return {
        status: 'needs_human_intervention',
        task_id: taskId,
        final_agent_id: 'none',
        hop_count: 0,
        max_hops: maxHops,
        final_output: report.tripped_reason,
        attempt_history: payload.attempt_history,
        modified_files: report.modified_files,
        human_report: report,
        duration_ms: Date.now() - startedAt,
      };
    }

    // Track in-flight reverse handoff requests emitted by adapter callbacks
    let adapterEmittedHandoff: HandoffRequestEvent | undefined;

    while (true) {
      adapterEmittedHandoff = undefined;
      const unsubscribe = currentAgent.onHandoffRequest((evt) => {
        if (evt.task_id === taskId) {
          adapterEmittedHandoff = evt;
        }
      });

      this.auditLogger.updateLiveState({
        status: 'running',
        current_agent_id: currentAgent.id,
        current_agent_name: currentAgent.name,
        hop_count: payload.hop_count,
        max_hops: maxHops,
        last_handoff_reason: payload.handoff_reason.summary,
      });

      this.auditLogger.append({
        timestamp: new Date().toISOString(),
        task_id: taskId,
        event_type: 'agent_executing',
        from_agent: payload.source_agent_id,
        to_agent: currentAgent.id,
        hop_count: payload.hop_count,
        max_hops: maxHops,
        summary: `${currentAgent.name} (${currentAgent.id}) executing hop ${payload.hop_count}/${maxHops}`,
      });

      const attemptStartedAt = new Date().toISOString();
      let execResult: AgentExecutionResult;

      try {
        await this.workspaceLock.acquire(input.project_path, taskId, currentAgent.id);
        this.auditLogger.append({
          timestamp: new Date().toISOString(),
          task_id: taskId,
          event_type: 'workspace_locked',
          to_agent: currentAgent.id,
          hop_count: payload.hop_count,
          max_hops: maxHops,
          summary: `Workspace lock acquired by ${currentAgent.id}`,
        });

        this.activeAdapters.set(taskId, currentAgent);
        execResult = await this.executeWithTimeout(
          currentAgent,
          payload,
          circuitBreaker.getExecutionTimeoutMs(),
        );
      } catch (err) {
        execResult = {
          status: 'failed',
          agent_id: currentAgent.id,
          output: '',
          steps: [`Uncaught exception while executing ${currentAgent.name}`],
          commands_executed: [],
          error_logs: [err instanceof Error ? err.message : String(err)],
          failure_reason: err instanceof Error ? err.message : String(err),
          duration_ms: 0,
        };
      } finally {
        unsubscribe();
        this.activeAdapters.delete(taskId);
        this.workspaceLock.release(input.project_path, taskId, currentAgent.id);
        this.auditLogger.append({
          timestamp: new Date().toISOString(),
          task_id: taskId,
          event_type: 'workspace_unlocked',
          from_agent: currentAgent.id,
          hop_count: payload.hop_count,
          max_hops: maxHops,
          summary: `Workspace lock released by ${currentAgent.id}`,
        });
      }

      // Check out-of-band reverse handoff posted to local HTTP callback server
      const httpReverseHandoff = this.callbackServer.consumePendingForTask(taskId);
      const effectiveHandoff = execResult.handoff_request ?? httpReverseHandoff ?? adapterEmittedHandoff;

      // Refresh workspace snapshot to capture any files modified during this hop
      const updatedSnapshot: WorkspaceContext = this.workspaceLock.captureWorkspaceSnapshot(
        input.project_path,
        [...payload.workspace_context.relevant_files, ...(execResult.modified_files ?? [])],
      );
      for (const f of updatedSnapshot.modified_files ?? []) {
        allModifiedFiles.add(f);
      }
      for (const f of execResult.modified_files ?? []) {
        allModifiedFiles.add(f);
      }
      payload.workspace_context = updatedSnapshot;

      const attemptRecord: AttemptRecord = {
        attempt_index: payload.attempt_history.length + 1,
        agent_id: currentAgent.id,
        agent_name: currentAgent.name,
        started_at: attemptStartedAt,
        finished_at: new Date().toISOString(),
        duration_ms: execResult.duration_ms,
        status:
          effectiveHandoff
            ? 'handoff_requested'
            : execResult.status === 'completed'
              ? 'succeeded'
              : execResult.status,
        steps: execResult.steps,
        commands_executed: execResult.commands_executed,
        error_logs: execResult.error_logs,
        failure_reason: effectiveHandoff?.reason.summary ?? execResult.failure_reason,
        partial_output: effectiveHandoff?.partial_output ?? execResult.output,
        modified_files: execResult.modified_files ?? updatedSnapshot.modified_files,
      };
      payload.attempt_history.push(attemptRecord);

      // Success path (no reverse handoff requested)
      if (execResult.status === 'completed' && !effectiveHandoff) {
        this.auditLogger.updateLiveState({
          status: 'completed',
          current_agent_id: currentAgent.id,
          current_agent_name: currentAgent.name,
          hop_count: payload.hop_count,
          max_hops: maxHops,
        });
        this.auditLogger.append({
          timestamp: new Date().toISOString(),
          task_id: taskId,
          event_type: 'task_completed',
          from_agent: currentAgent.id,
          hop_count: payload.hop_count,
          max_hops: maxHops,
          summary: `Task completed successfully by ${currentAgent.name} after ${payload.hop_count} handoff(s).`,
          modified_files: Array.from(allModifiedFiles),
        });

        return {
          status: 'completed',
          task_id: taskId,
          final_agent_id: currentAgent.id,
          hop_count: payload.hop_count,
          max_hops: maxHops,
          final_output: execResult.output,
          attempt_history: payload.attempt_history,
          modified_files: Array.from(allModifiedFiles),
          duration_ms: Date.now() - startedAt,
        };
      }

      if (execResult.status === 'cancelled') {
        return {
          status: 'cancelled',
          task_id: taskId,
          final_agent_id: currentAgent.id,
          hop_count: payload.hop_count,
          max_hops: maxHops,
          final_output: 'Task cancelled.',
          attempt_history: payload.attempt_history,
          modified_files: Array.from(allModifiedFiles),
          duration_ms: Date.now() - startedAt,
        };
      }

      // Failure or Handoff Requested -> Check duplicate error circuit breaker first
      const dupCheck = circuitBreaker.recordAttemptErrors(attemptRecord);
      if (dupCheck.tripped) {
        return this.tripCircuitBreaker(
          circuitBreaker,
          payload,
          currentAgent.id,
          dupCheck.reason!,
          Array.from(allModifiedFiles),
          startedAt,
        );
      }

      // Prepare next hop
      const nextReason: HandoffReason = effectiveHandoff?.reason ?? {
        category: execResult.status === 'timed_out' ? 'timeout' : 'consecutive_errors',
        summary: execResult.failure_reason ?? `${currentAgent.name} could not complete the task.`,
        expected_subtask: `Take over from ${currentAgent.name}, avoid previously failed approaches, and complete: ${input.original_goal}`,
      };

      const nextAgent = await this.selectNextAgent({
        preferredAgentId: effectiveHandoff?.target_agent_id,
        excludeAgentId: currentAgent.id,
        requiredCapabilities: nextReason.required_capabilities,
      });

      const nextHopCount = payload.hop_count + 1;
      const hopCheck = circuitBreaker.checkBeforeHop(payload.hop_count, Boolean(nextAgent));
      if (hopCheck.tripped || !nextAgent) {
        return this.tripCircuitBreaker(
          circuitBreaker,
          payload,
          currentAgent.id,
          hopCheck.reason ?? 'No healthy peer agent available for handoff.',
          Array.from(allModifiedFiles),
          startedAt,
        );
      }

      this.auditLogger.append({
        timestamp: new Date().toISOString(),
        task_id: taskId,
        event_type: httpReverseHandoff ? 'reverse_handoff_received' : 'handoff_triggered',
        from_agent: currentAgent.id,
        to_agent: nextAgent.id,
        hop_count: nextHopCount,
        max_hops: maxHops,
        summary: `Handoff ${currentAgent.name} -> ${nextAgent.name}: ${nextReason.summary}`,
        modified_files: Array.from(allModifiedFiles),
      });

      payload.source_agent_id = currentAgent.id;
      payload.target_agent_id = nextAgent.id;
      payload.handoff_reason = nextReason;
      payload.hop_count = nextHopCount;
      currentAgent = nextAgent;
    }
  }

  private tripCircuitBreaker(
    circuitBreaker: CircuitBreaker,
    payload: HandoffPayload,
    lastAgentId: string,
    reason: string,
    modifiedFiles: string[],
    startedAt: number,
  ): OrchestrationResult {
    const report = circuitBreaker.buildHumanInterventionReport(payload, reason, modifiedFiles);

    this.auditLogger.updateLiveState({
      status: 'needs_human_intervention',
      current_agent_id: lastAgentId,
      hop_count: payload.hop_count,
      max_hops: payload.max_hops,
      last_handoff_reason: reason,
    });

    this.auditLogger.append({
      timestamp: new Date().toISOString(),
      task_id: payload.task_id,
      event_type: 'circuit_breaker_tripped',
      from_agent: lastAgentId,
      hop_count: payload.hop_count,
      max_hops: payload.max_hops,
      summary: reason,
      modified_files: modifiedFiles,
    });

    return {
      status: 'needs_human_intervention',
      task_id: payload.task_id,
      final_agent_id: lastAgentId,
      hop_count: payload.hop_count,
      max_hops: payload.max_hops,
      final_output: `Circuit breaker tripped: ${reason}`,
      attempt_history: payload.attempt_history,
      modified_files: modifiedFiles,
      human_report: report,
      duration_ms: Date.now() - startedAt,
    };
  }

  private async executeWithTimeout(
    adapter: IAgentAdapter,
    payload: HandoffPayload,
    timeoutMs: number,
  ): Promise<AgentExecutionResult> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        adapter.execute(payload),
        new Promise<AgentExecutionResult>((resolve) => {
          timer = setTimeout(() => {
            void adapter.cancel(payload.task_id);
            resolve({
              status: 'timed_out',
              agent_id: adapter.id,
              output: '',
              steps: [`Execution timed out after ${timeoutMs}ms`],
              commands_executed: [],
              error_logs: [`OrchestratorBus timeout (${timeoutMs}ms) reached for ${adapter.id}`],
              failure_reason: `${adapter.name} timed out after ${timeoutMs}ms`,
              duration_ms: timeoutMs,
            });
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async selectNextAgent(options: {
    preferredAgentId?: string;
    excludeAgentId?: string;
    requiredCapabilities?: string[];
  }): Promise<IAgentAdapter | undefined> {
    const enabled = this.registry.listEnabled();

    // 1. Honor explicit target_agent_id if enabled, healthy, and not excluded
    if (options.preferredAgentId && options.preferredAgentId !== options.excludeAgentId) {
      const target = enabled.find((e) => e.adapter.id === options.preferredAgentId);
      if (target) {
        const health = await target.adapter.healthCheck();
        if (health.healthy) return target.adapter;
      }
    }

    // 2. Build ordered candidate list: fallback_chain first, then remaining by priority
    const orderedIds = [
      ...this.config.fallback_chain,
      ...enabled.map((e) => e.adapter.id),
    ];
    const uniqueOrdered = Array.from(new Set(orderedIds)).filter(
      (id) => id !== options.excludeAgentId,
    );

    const candidates = uniqueOrdered
      .map((id) => enabled.find((e) => e.adapter.id === id))
      .filter((item): item is NonNullable<typeof item> => Boolean(item));

    // 3. If requiredCapabilities specified, prefer candidates matching all/most tags
    if (options.requiredCapabilities && options.requiredCapabilities.length > 0) {
      const scored = [...candidates].sort((a, b) => {
        const scoreA = options.requiredCapabilities!.filter((cap) =>
          a.adapter.capabilities.includes(cap),
        ).length;
        const scoreB = options.requiredCapabilities!.filter((cap) =>
          b.adapter.capabilities.includes(cap),
        ).length;
        return scoreB - scoreA;
      });
      for (const candidate of scored) {
        const health = await candidate.adapter.healthCheck();
        if (health.healthy) return candidate.adapter;
      }
    }

    // 4. Fallback chain order
    for (const candidate of candidates) {
      const health = await candidate.adapter.healthCheck();
      if (health.healthy) return candidate.adapter;
    }

    return undefined;
  }
}
