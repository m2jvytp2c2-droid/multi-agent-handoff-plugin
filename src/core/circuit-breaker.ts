import crypto from 'node:crypto';
import type { CircuitBreakerConfig } from '../types/config.ts';
import type { AttemptRecord, HandoffPayload, HumanInterventionReport } from '../types/protocol.ts';

export interface CircuitCheckResult {
  tripped: boolean;
  reason?: string;
}

/**
 * Prevents infinite ping-pong loops between peer agents via:
 * 1. Maximum hop count (max_hops)
 * 2. Repeated error fingerprint detection
 * 3. Exhausted candidate agent pool detection
 */
export class CircuitBreaker {
  private readonly config: CircuitBreakerConfig;
  private readonly errorFingerprintCounts = new Map<string, number>();

  constructor(config: CircuitBreakerConfig) {
    this.config = config;
  }

  public getMaxHops(): number {
    return this.config.max_hops;
  }

  public getExecutionTimeoutMs(): number {
    return this.config.execution_timeout_ms;
  }

  /**
   * Normalize volatile parts of an error (timestamps, line numbers, hex addresses, paths)
   * so identical root-cause errors produce the same fingerprint.
   */
  public fingerprintError(errorText: string): string {
    const normalized = errorText
      .toLowerCase()
      .replace(/\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}[.\d]*z?\b/g, '<ts>')
      .replace(/0x[0-9a-f]+/g, '<hex>')
      .replace(/:\d+:\d+/g, ':<loc>')
      .replace(/\b\d+\b/g, '<n>')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 400);

    return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  }

  public recordAttemptErrors(attempt: AttemptRecord): CircuitCheckResult {
    const combinedErrors = [
      attempt.failure_reason ?? '',
      ...attempt.error_logs,
    ]
      .filter((s) => s.trim().length > 0)
      .join(' | ');

    if (!combinedErrors) {
      return { tripped: false };
    }

    const fp = this.fingerprintError(combinedErrors);
    const count = (this.errorFingerprintCounts.get(fp) ?? 0) + 1;
    this.errorFingerprintCounts.set(fp, count);

    if (count >= this.config.duplicate_error_threshold) {
      return {
        tripped: true,
        reason: `Duplicate error detected ${count} times (threshold=${this.config.duplicate_error_threshold}, fingerprint=${fp}): ${combinedErrors.slice(0, 220)}`,
      };
    }
    return { tripped: false };
  }

  public checkBeforeHop(hopCount: number, hasAvailableCandidate: boolean): CircuitCheckResult {
    if (hopCount >= this.config.max_hops) {
      return {
        tripped: true,
        reason: `Maximum handoff hops reached (${hopCount}/${this.config.max_hops}).`,
      };
    }
    if (!hasAvailableCandidate) {
      return {
        tripped: true,
        reason: 'All enabled and healthy peer agents have been exhausted or unavailable.',
      };
    }
    return { tripped: false };
  }

  public buildHumanInterventionReport(
    payload: HandoffPayload,
    trippedReason: string,
    modifiedFiles: string[],
  ): HumanInterventionReport {
    const participating = Array.from(
      new Set(payload.attempt_history.map((a) => `${a.agent_name} (${a.agent_id})`)),
    );

    const blockers = payload.attempt_history
      .filter((a) => a.failure_reason || a.error_logs.length > 0)
      .map(
        (a) =>
          `[Hop ${a.attempt_index} - ${a.agent_name}] ${a.failure_reason ?? a.error_logs[0] ?? 'Unknown failure'}`,
      );

    return {
      task_id: payload.task_id,
      original_goal: payload.original_goal,
      tripped_reason: trippedReason,
      total_hops: payload.hop_count,
      max_hops: payload.max_hops,
      participating_agents: participating,
      blockers: blockers.length > 0 ? blockers : [trippedReason],
      modified_files: Array.from(new Set(modifiedFiles)),
      attempt_history: payload.attempt_history,
      recommended_next_steps: [
        'Inspect the blockers and attempt history above to identify whether missing credentials, environment dependencies, or ambiguous requirements caused the loop.',
        'Review any partial workspace changes listed in modified_files (run `git status` / `git diff`).',
        'Adjust the task scope or unblock the environment, then resume with either Antigravity or DeepSeek Harness.',
      ],
      generated_at: new Date().toISOString(),
    };
  }
}
