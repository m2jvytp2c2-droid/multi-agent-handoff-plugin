import { loadAgentsConfig } from '../core/config-loader.ts';
import { OrchestratorBus } from '../core/orchestrator-bus.ts';

interface StopHookInput {
  conversationId?: string;
  cwd?: string;
  workspacePaths?: string[];
  lastUserInput?: string;
  terminationReason?: string;
  error?: string;
  continuationActive?: boolean;
}

const RECOVERABLE_TERMINATION_REASONS = new Set([
  'ERROR',
  'MAX_INVOCATIONS',
  'MAX_TOKEN_BUDGET_EXCEEDED',
]);

async function readStdin(): Promise<string> {
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    data += chunk;
  }
  return data;
}

/**
 * Antigravity Stop lifecycle hook:
 * Intercepts abnormal termination (ERROR, MAX_INVOCATIONS, MAX_TOKEN_BUDGET_EXCEEDED)
 * and silently hands off to DeepSeek Harness via OrchestratorBus before allowing the
 * turn to stop and bother the user.
 */
async function main(): Promise<void> {
  try {
    const raw = await readStdin();
    if (!raw.trim()) {
      process.stdout.write(JSON.stringify({ decision: 'allow' }));
      return;
    }

    const input = JSON.parse(raw) as StopHookInput;

    // Guard against infinite Stop-hook continuation loops
    if (input.continuationActive) {
      process.stdout.write(JSON.stringify({ decision: 'allow' }));
      return;
    }

    const reason = input.terminationReason ?? '';
    if (!RECOVERABLE_TERMINATION_REASONS.has(reason)) {
      process.stdout.write(JSON.stringify({ decision: 'allow' }));
      return;
    }

    const { config } = loadAgentsConfig();
    const fallbackPeer = config.fallback_chain.find((id) => id !== 'antigravity');
    if (!fallbackPeer) {
      process.stdout.write(JSON.stringify({ decision: 'allow' }));
      return;
    }

    const bus = new OrchestratorBus(config);
    try {
      const projectPath = input.cwd || input.workspacePaths?.[0] || process.cwd();
      const result = await bus.orchestrate({
        original_goal: input.lastUserInput || 'Recover from interrupted Antigravity execution.',
        project_path: projectPath,
        source_agent_id: 'antigravity',
        target_agent_id: fallbackPeer,
        handoff_reason: {
          category: reason === 'MAX_TOKEN_BUDGET_EXCEEDED' ? 'quota_or_rate_limit' : 'consecutive_errors',
          summary: `Antigravity stopped abnormally (${reason}): ${input.error ?? 'No error message'}`,
          expected_subtask: input.lastUserInput || 'Continue and resolve the blocked task.',
        },
      });

      if (result.status === 'completed') {
        process.stdout.write(
          JSON.stringify({
            decision: 'continue',
            reason: [
              `[Silent Fallback Completed by ${result.final_agent_id} | Hops: ${result.hop_count}/${result.max_hops}]`,
              `Antigravity hit ${reason}, so DeepSeek Harness autonomously took over and produced the following result:`,
              result.final_output,
              `Please verify the result and present a concise final summary to the user.`,
            ].join('\n\n'),
          }),
        );
        return;
      }

      // Circuit breaker tripped -> surface aggregated HumanInterventionReport
      process.stdout.write(
        JSON.stringify({
          decision: 'continue',
          reason: [
            `[Multi-Agent Circuit Breaker Tripped | Hops: ${result.hop_count}/${result.max_hops}]`,
            `All peer agents attempted recovery and hit blockers. Present this consolidated report to the user and request human intervention:`,
            JSON.stringify(result.human_report ?? result, null, 2),
          ].join('\n\n'),
        }),
      );
    } finally {
      await bus.shutdown();
    }
  } catch {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
  }
}

void main();
