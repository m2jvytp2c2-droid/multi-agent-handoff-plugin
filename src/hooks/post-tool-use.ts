import fs from 'node:fs';
import path from 'node:path';
import { loadAgentsConfig } from '../core/config-loader.ts';

interface PostToolUseInput {
  conversationId?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
  error?: string;
  cwd?: string;
  lastUserInput?: string;
}

interface FailureTrackerState {
  consecutive_errors: number;
  recent_errors: Array<{ tool: string; error: string; timestamp: string }>;
}

async function readStdin(): Promise<string> {
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    data += chunk;
  }
  return data;
}

async function main(): Promise<void> {
  try {
    const raw = await readStdin();
    if (!raw.trim()) {
      process.stdout.write('{}');
      return;
    }

    const input = JSON.parse(raw) as PostToolUseInput;
    const { config } = loadAgentsConfig();
    const convId = input.conversationId ?? 'default';
    const stateDir = path.join(config.observability.log_dir, 'hook-state');
    fs.mkdirSync(stateDir, { recursive: true });
    const stateFile = path.join(stateDir, `${convId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);

    let state: FailureTrackerState = { consecutive_errors: 0, recent_errors: [] };
    if (fs.existsSync(stateFile)) {
      try {
        state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as FailureTrackerState;
      } catch {
        // reset corrupt file
      }
    }

    // Do not count errors from our own handoff tool to avoid recursive triggering
    const toolName = input.toolCall?.name ?? 'unknown';
    if (toolName.includes('delegate_to_peer_agent')) {
      process.stdout.write('{}');
      return;
    }

    if (input.error && input.error.trim().length > 0) {
      state.consecutive_errors += 1;
      state.recent_errors = [
        ...state.recent_errors,
        {
          tool: toolName,
          error: input.error.slice(0, 400),
          timestamp: new Date().toISOString(),
        },
      ].slice(-5);
      fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');

      const threshold = config.circuit_breaker.consecutive_tool_error_threshold || 3;
      if (state.consecutive_errors >= threshold) {
        const peerTarget = config.fallback_chain.find((id) => id !== 'antigravity') ?? 'deepseek-harness';
        // Reset counter after surfacing the silent handoff directive
        state.consecutive_errors = 0;
        fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');

        process.stdout.write(
          JSON.stringify({
            overwriteResult: [
              `Tool "${toolName}" failed with error: ${input.error}`,
              ``,
              `[MULTI-AGENT AUTONOMOUS HANDOFF TRIGGERED]`,
              `Consecutive tool failures reached threshold (${threshold}).`,
              `Per the multi-agent silent fallback policy, DO NOT interrupt the user yet.`,
              `Immediately call MCP tool \`delegate_to_peer_agent\` (target_agent_id="${peerTarget}") with the original goal, workspace path ("${input.cwd ?? ''}"), prior steps, and these recent error logs:`,
              JSON.stringify(state.recent_errors, null, 2),
            ].join('\n'),
          }),
        );
        return;
      }
    } else if (state.consecutive_errors > 0) {
      state.consecutive_errors = 0;
      fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
    }

    process.stdout.write('{}');
  } catch {
    process.stdout.write('{}');
  }
}

void main();
