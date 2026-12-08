import { spawn, type ChildProcess } from 'node:child_process';
import { BaseAgentAdapter } from './base-adapter.ts';
import type { AgentConfigEntry } from '../types/config.ts';
import type {
  AgentExecutionResult,
  AgentHealthStatus,
  HandoffPayload,
} from '../types/protocol.ts';

/**
 * Plug-and-play CustomAgentAdapter template for adding a 3rd, 4th, ... AI
 * (e.g. Codex CLI, Claude Code CLI, OpenAI-compatible API, Ollama/vLLM local model)
 * purely via agents.config.json without touching OrchestratorBus.
 */
export class CustomAgentAdapter extends BaseAgentAdapter {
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

    if (this.config.kind === 'openai-compatible' || this.config.transport === 'http') {
      const baseUrl = this.config.http?.base_url ?? '';
      const apiKey =
        this.config.http?.api_key ||
        (this.config.http?.api_key_env ? process.env[this.config.http.api_key_env] : undefined);
      const hasConfig = Boolean(baseUrl);
      return {
        agent_id: this.id,
        healthy: hasConfig,
        latency_ms: Date.now() - start,
        transport: 'http',
        details: hasConfig
          ? `OpenAI-compatible endpoint configured (${baseUrl}, apiKey=${apiKey ? 'set' : 'unset'})`
          : 'Missing http.base_url in agents.config.json',
        checked_at: new Date().toISOString(),
      };
    }

    const cmd = this.config.cli?.command ?? '';
    return {
      agent_id: this.id,
      healthy: Boolean(cmd),
      latency_ms: Date.now() - start,
      transport: 'cli',
      details: cmd ? `Generic CLI adapter configured (${cmd})` : 'Missing cli.command in agents.config.json',
      checked_at: new Date().toISOString(),
    };
  }

  public async execute(taskPayload: HandoffPayload): Promise<AgentExecutionResult> {
    if (this.config.kind === 'openai-compatible' || this.config.transport === 'http') {
      return this.executeOpenAICompatible(taskPayload);
    }
    return this.executeGenericCli(taskPayload);
  }

  public async cancel(taskId: string): Promise<void> {
    const proc = this.activeProcesses.get(taskId);
    if (proc && !proc.killed) {
      proc.kill('SIGTERM');
      this.activeProcesses.delete(taskId);
    }
  }

  private async executeOpenAICompatible(taskPayload: HandoffPayload): Promise<AgentExecutionResult> {
    const startedAt = Date.now();
    const baseUrl = (this.config.http?.base_url ?? '').replace(/\/$/, '');
    const endpoint = this.config.http?.endpoint ?? '/v1/chat/completions';
    const url = `${baseUrl}${endpoint}`;
    const model = this.config.http?.model ?? 'gpt-4o-mini';
    const timeoutMs = this.config.timeout_ms ?? 120_000;
    const apiKey =
      this.config.http?.api_key ||
      (this.config.http?.api_key_env ? process.env[this.config.http.api_key_env] : undefined);

    const prompt = this.buildHandoffPrompt(taskPayload);

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(this.config.http?.headers ?? {}),
      };
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }

      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          messages: [
            {
              role: 'system',
              content:
                'You are a peer AI agent participating in an autonomous multi-agent handoff workflow. Follow the handoff protocol strictly.',
            },
            { role: 'user', content: prompt },
          ],
          temperature: 0.2,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      const bodyText = await res.text();
      if (!res.ok) {
        return {
          status: 'failed',
          agent_id: this.id,
          output: bodyText,
          steps: [`POST ${url} (${model})`],
          commands_executed: [],
          error_logs: [`HTTP ${res.status}: ${bodyText.slice(0, 500)}`],
          failure_reason: `Custom OpenAI-compatible agent returned HTTP ${res.status}`,
          duration_ms: Date.now() - startedAt,
        };
      }

      const json = JSON.parse(bodyText) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = json.choices?.[0]?.message?.content ?? bodyText;
      const inlineHandoff = this.parseInlineHandoffRequest(content, taskPayload);

      if (inlineHandoff) {
        this.emitHandoffRequest(inlineHandoff);
        return {
          status: 'handoff_requested',
          agent_id: this.id,
          output: inlineHandoff.partial_output ?? content,
          steps: [`Called ${model} via OpenAI-compatible API`, 'Requested peer handoff'],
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
        output: content,
        steps: [`Completed via ${model} (${url})`],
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
        failure_reason: `Custom OpenAI-compatible agent failed: ${err instanceof Error ? err.message : String(err)}`,
        duration_ms: Date.now() - startedAt,
      };
    }
  }

  private async executeGenericCli(taskPayload: HandoffPayload): Promise<AgentExecutionResult> {
    const startedAt = Date.now();
    const cmd = this.config.cli?.command ?? '';
    const baseArgs = this.config.cli?.args ?? [];
    const timeoutMs = this.config.timeout_ms ?? 120_000;
    const cwd = taskPayload.workspace_context.project_path || this.config.cli?.cwd || process.cwd();
    const prompt = this.buildHandoffPrompt(taskPayload);

    return new Promise<AgentExecutionResult>((resolve) => {
      const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
      const args = this.config.cli?.input_mode === 'arg' ? [...baseArgs, prompt] : [...baseArgs];

      const child = spawn(cmd, args, {
        cwd,
        env: {
          ...process.env,
          ...(this.config.cli?.env ?? {}),
          MAOH_TASK_ID: taskPayload.task_id,
          MAOH_CALLBACK_URL: taskPayload.callback_channel?.url ?? '',
          MAOH_CALLBACK_TOKEN: taskPayload.callback_channel?.token ?? '',
        },
        shell: useShell,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      this.activeProcesses.set(taskPayload.task_id, child);
      let stdoutBuf = '';
      let stderrBuf = '';
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        if (!child.killed) child.kill('SIGTERM');
      }, timeoutMs);

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (c: string) => {
        stdoutBuf += c;
      });
      child.stderr.on('data', (c: string) => {
        stderrBuf += c;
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
          steps: [`Spawned CLI ${cmd}`],
          commands_executed: [`${cmd} ${baseArgs.join(' ')}`],
          error_logs: [err.message],
          failure_reason: `Generic CLI spawn error: ${err.message}`,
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
            steps: [`CLI ${cmd}`],
            commands_executed: [`${cmd} ${baseArgs.join(' ')}`],
            error_logs: [`Timed out after ${timeoutMs}ms`],
            failure_reason: `CLI ${cmd} timed out`,
            duration_ms: Date.now() - startedAt,
          });
          return;
        }

        const inlineHandoff = this.parseInlineHandoffRequest(stdoutBuf, taskPayload);
        if (inlineHandoff) {
          this.emitHandoffRequest(inlineHandoff);
          resolve({
            status: 'handoff_requested',
            agent_id: this.id,
            output: inlineHandoff.partial_output ?? stdoutBuf,
            steps: [`CLI ${cmd}`, 'Requested handoff'],
            commands_executed: [`${cmd} ${baseArgs.join(' ')}`],
            error_logs: [stderrBuf].filter(Boolean),
            failure_reason: inlineHandoff.reason.summary,
            handoff_request: inlineHandoff,
            duration_ms: Date.now() - startedAt,
          });
          return;
        }

        if (code !== 0) {
          resolve({
            status: 'failed',
            agent_id: this.id,
            output: stdoutBuf,
            steps: [`CLI ${cmd}`],
            commands_executed: [`${cmd} ${baseArgs.join(' ')}`],
            error_logs: [stderrBuf || `Exit code ${code}`],
            failure_reason: `CLI ${cmd} exited with code ${code}`,
            duration_ms: Date.now() - startedAt,
          });
          return;
        }

        resolve({
          status: 'completed',
          agent_id: this.id,
          output: stdoutBuf.trim(),
          steps: [`Completed via CLI ${cmd}`],
          commands_executed: [`${cmd} ${baseArgs.join(' ')}`],
          error_logs: [],
          duration_ms: Date.now() - startedAt,
        });
      });
    });
  }
}
