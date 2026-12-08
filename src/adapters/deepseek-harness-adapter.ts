import fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { BaseAgentAdapter } from './base-adapter.ts';
import type { AgentConfigEntry } from '../types/config.ts';
import type {
  AgentExecutionResult,
  AgentHealthStatus,
  HandoffPayload,
} from '../types/protocol.ts';

/**
 * DeepSeek Harness Adapter (`dsh`).
 * Supports:
 * 1. `cli` mode (default): invokes `dsh --profile headless --json -`, passing structured handoff context via stdin
 *    and streaming NDJSON run events from stdout.
 * 2. `http` mode: connects to `dsh --profile web` or any DeepSeek Harness HTTP bridge endpoint.
 * 3. Reverse handoff channel: injects MAOH_CALLBACK_URL + MAOH_CALLBACK_TOKEN env vars AND
 *    parses inline [[HANDOFF_REQUEST]]...[[/HANDOFF_REQUEST]] blocks.
 */
export class DeepSeekHarnessAdapter extends BaseAgentAdapter {
  private readonly activeProcesses = new Map<string, ChildProcess>();

  constructor(config: AgentConfigEntry) {
    super(config);
  }

  public async healthCheck(): Promise<AgentHealthStatus> {
    const start = Date.now();
    if (!this.config.enabled) {
      return {
        agent_id: this.id,
        healthy: false,
        latency_ms: 0,
        transport: this.config.transport,
        details: 'Disabled in agents.config.json',
        checked_at: new Date().toISOString(),
      };
    }

    if (this.config.transport === 'http') {
      const url = this.config.http?.health_endpoint ?? `${this.config.http?.base_url ?? 'http://127.0.0.1:3000'}/health`;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
        return {
          agent_id: this.id,
          healthy: res.ok,
          latency_ms: Date.now() - start,
          transport: 'http',
          details: `HTTP ${res.status} from ${url}`,
          checked_at: new Date().toISOString(),
        };
      } catch (err) {
        return {
          agent_id: this.id,
          healthy: false,
          latency_ms: Date.now() - start,
          transport: 'http',
          details: err instanceof Error ? err.message : String(err),
          checked_at: new Date().toISOString(),
        };
      }
    }

    // Default CLI healthCheck: verify executable exists or responds to --version
    const cmd = this.config.cli?.command ?? 'dsh';
    if (cmd.includes('\\') || cmd.includes('/')) {
      const exists = fs.existsSync(cmd);
      return {
        agent_id: this.id,
        healthy: exists,
        latency_ms: Date.now() - start,
        transport: 'cli',
        details: exists ? `DeepSeek Harness CLI found at ${cmd}` : `CLI binary not found at ${cmd}`,
        checked_at: new Date().toISOString(),
      };
    }

    return {
      agent_id: this.id,
      healthy: true,
      latency_ms: Date.now() - start,
      transport: 'cli',
      details: `Configured CLI command: ${cmd}`,
      checked_at: new Date().toISOString(),
    };
  }

  public async execute(taskPayload: HandoffPayload): Promise<AgentExecutionResult> {
    if (this.config.transport === 'http') {
      return this.executeViaHttp(taskPayload);
    }
    return this.executeViaCli(taskPayload);
  }

  public async cancel(taskId: string): Promise<void> {
    const proc = this.activeProcesses.get(taskId);
    if (proc && !proc.killed) {
      proc.kill('SIGTERM');
      this.activeProcesses.delete(taskId);
    }
  }

  private async executeViaCli(taskPayload: HandoffPayload): Promise<AgentExecutionResult> {
    const startedAt = Date.now();
    const cmd = this.config.cli?.command ?? 'dsh';
    const baseArgs = this.config.cli?.args ?? ['--profile', 'headless', '--json', '-'];
    const timeoutMs = this.config.timeout_ms ?? 180_000;
    const cwd = taskPayload.workspace_context.project_path || this.config.cli?.cwd || process.cwd();
    const prompt = this.buildHandoffPrompt(taskPayload);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(this.config.cli?.env ?? {}),
      MAOH_TASK_ID: taskPayload.task_id,
      MAOH_HOP_COUNT: String(taskPayload.hop_count),
      MAOH_SOURCE_AGENT: taskPayload.source_agent_id,
    };
    if (taskPayload.callback_channel) {
      env.MAOH_CALLBACK_URL = taskPayload.callback_channel.url;
      env.MAOH_CALLBACK_TOKEN = taskPayload.callback_channel.token;
    }

    return new Promise<AgentExecutionResult>((resolve) => {
      const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
      const args = this.config.cli?.input_mode === 'arg' ? [...baseArgs, prompt] : [...baseArgs];

      const child = spawn(cmd, args, {
        cwd,
        env,
        shell: useShell,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      this.activeProcesses.set(taskPayload.task_id, child);

      let stdoutBuf = '';
      let stderrBuf = '';
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        if (!child.killed) {
          child.kill('SIGTERM');
        }
      }, timeoutMs);

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');

      child.stdout.on('data', (chunk: string) => {
        stdoutBuf += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderrBuf += chunk;
      });

      if (this.config.cli?.input_mode !== 'arg') {
        child.stdin.write(prompt, 'utf8');
        child.stdin.end();
      }

      child.on('error', (err) => {
        clearTimeout(timer);
        this.activeProcesses.delete(taskPayload.task_id);
        resolve({
          status: 'failed',
          agent_id: this.id,
          output: stdoutBuf,
          steps: [`Spawned DeepSeek Harness CLI: ${cmd}`],
          commands_executed: [`${cmd} ${baseArgs.join(' ')}`],
          error_logs: [err.message, stderrBuf].filter(Boolean),
          failure_reason: `Failed to spawn DeepSeek Harness CLI: ${err.message}`,
          duration_ms: Date.now() - startedAt,
        });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        this.activeProcesses.delete(taskPayload.task_id);

        if (timedOut) {
          resolve({
            status: 'timed_out',
            agent_id: this.id,
            output: stdoutBuf,
            steps: ['Executed DeepSeek Harness headless CLI'],
            commands_executed: [`${cmd} ${baseArgs.join(' ')}`],
            error_logs: [`Timed out after ${timeoutMs}ms`, stderrBuf].filter(Boolean),
            failure_reason: `DeepSeek Harness timed out after ${timeoutMs}ms`,
            duration_ms: Date.now() - startedAt,
          });
          return;
        }

        const parsed = this.parseCliOutput(stdoutBuf, Boolean(this.config.cli?.json_stream));
        const inlineHandoff = this.parseInlineHandoffRequest(parsed.finalText, taskPayload);

        if (inlineHandoff) {
          this.emitHandoffRequest(inlineHandoff);
          resolve({
            status: 'handoff_requested',
            agent_id: this.id,
            output: inlineHandoff.partial_output ?? parsed.finalText,
            steps: parsed.steps.length > 0 ? parsed.steps : ['DeepSeek Harness requested reverse handoff'],
            commands_executed: [`${cmd} ${baseArgs.join(' ')}`],
            error_logs: [stderrBuf].filter(Boolean),
            failure_reason: inlineHandoff.reason.summary,
            handoff_request: inlineHandoff,
            session_id: parsed.sessionId,
            duration_ms: Date.now() - startedAt,
          });
          return;
        }

        if (code !== 0) {
          resolve({
            status: 'failed',
            agent_id: this.id,
            output: parsed.finalText,
            steps: parsed.steps,
            commands_executed: [`${cmd} ${baseArgs.join(' ')}`],
            error_logs: [stderrBuf || `Process exited with code ${code}`].filter(Boolean),
            failure_reason: `DeepSeek Harness exited with code ${code}`,
            session_id: parsed.sessionId,
            duration_ms: Date.now() - startedAt,
          });
          return;
        }

        resolve({
          status: 'completed',
          agent_id: this.id,
          output: parsed.finalText,
          steps: parsed.steps.length > 0 ? parsed.steps : ['Completed via DeepSeek Harness headless CLI'],
          commands_executed: [`${cmd} ${baseArgs.join(' ')}`],
          error_logs: [],
          session_id: parsed.sessionId,
          duration_ms: Date.now() - startedAt,
        });
      });
    });
  }

  /**
   * Parses `dsh --profile headless --json` newline-delimited JSON run events or plain text.
   */
  private parseCliOutput(
    rawStdout: string,
    isJsonStream: boolean,
  ): { finalText: string; steps: string[]; sessionId?: string } {
    if (!isJsonStream) {
      return { finalText: rawStdout.trim(), steps: [] };
    }

    const lines = rawStdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const steps: string[] = [];
    const textChunks: string[] = [];
    let sessionId: string | undefined;

    for (const line of lines) {
      try {
        const evt = JSON.parse(line) as Record<string, unknown>;
        if (typeof evt.sessionId === 'string') sessionId = evt.sessionId;
        if (typeof evt.session_id === 'string') sessionId = evt.session_id;

        const evtType = String(evt.type ?? evt.event ?? '');
        if (evtType) {
          steps.push(`dsh:${evtType}`);
        }
        if (typeof evt.text === 'string') {
          textChunks.push(evt.text);
        } else if (typeof evt.content === 'string') {
          textChunks.push(evt.content);
        } else if (typeof evt.message === 'string') {
          textChunks.push(evt.message);
        } else if (typeof evt.result === 'string') {
          textChunks.push(evt.result);
        }
      } catch {
        textChunks.push(line);
      }
    }

    return {
      finalText: textChunks.join('\n').trim() || rawStdout.trim(),
      steps,
      sessionId,
    };
  }

  private async executeViaHttp(taskPayload: HandoffPayload): Promise<AgentExecutionResult> {
    const startedAt = Date.now();
    const baseUrl = this.config.http?.base_url ?? 'http://127.0.0.1:3000';
    const endpoint = this.config.http?.endpoint ?? '/api/tasks';
    const url = `${baseUrl.replace(/\/$/, '')}${endpoint}`;
    const timeoutMs = this.config.timeout_ms ?? 180_000;
    const prompt = this.buildHandoffPrompt(taskPayload);

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(this.config.http?.headers ?? {}),
      };
      const apiKey =
        this.config.http?.api_key ||
        (this.config.http?.api_key_env ? process.env[this.config.http.api_key_env] : undefined);
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }

      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          task_id: taskPayload.task_id,
          prompt,
          payload: taskPayload,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      const text = await res.text();
      if (!res.ok) {
        return {
          status: 'failed',
          agent_id: this.id,
          output: text,
          steps: [`POST ${url}`],
          commands_executed: [],
          error_logs: [`HTTP ${res.status}: ${text.slice(0, 500)}`],
          failure_reason: `DeepSeek Harness HTTP API returned ${res.status}`,
          duration_ms: Date.now() - startedAt,
        };
      }

      let outputText = text;
      try {
        const json = JSON.parse(text) as Record<string, unknown>;
        outputText = String(json.output ?? json.result ?? json.message ?? text);
      } catch {
        // plain text response
      }

      const inlineHandoff = this.parseInlineHandoffRequest(outputText, taskPayload);
      if (inlineHandoff) {
        this.emitHandoffRequest(inlineHandoff);
        return {
          status: 'handoff_requested',
          agent_id: this.id,
          output: inlineHandoff.partial_output ?? outputText,
          steps: [`POST ${url}`, 'DeepSeek Harness requested reverse handoff'],
          commands_executed: [],
          error_logs: [],
          failure_reason: inlineHandoff.reason.summary,
          handoff_request: inlineHandoff,
          duration_ms: Date.now() - startedAt,
        };
      }

      return {
        status: 'completed',
        agent_id: this.id,
        output: outputText,
        steps: [`POST ${url}`],
        commands_executed: [],
        error_logs: [],
        duration_ms: Date.now() - startedAt,
      };
    } catch (err) {
      return {
        status: 'failed',
        agent_id: this.id,
        output: '',
        steps: [`POST ${url}`],
        commands_executed: [],
        error_logs: [err instanceof Error ? err.message : String(err)],
        failure_reason: `DeepSeek Harness HTTP error: ${err instanceof Error ? err.message : String(err)}`,
        duration_ms: Date.now() - startedAt,
      };
    }
  }
}
