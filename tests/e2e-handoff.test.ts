import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { OrchestratorBus } from '../src/core/orchestrator-bus.ts';
import { AdapterRegistry } from '../src/core/adapter-registry.ts';
import { BaseAgentAdapter } from '../src/adapters/base-adapter.ts';
import { WorkspaceLockManager } from '../src/core/workspace-lock.ts';
import type { AgentsConfig, AgentConfigEntry } from '../src/types/config.ts';
import type {
  AgentExecutionResult,
  AgentHealthStatus,
  HandoffPayload,
} from '../src/types/protocol.ts';

class MockScriptedAdapter extends BaseAgentAdapter {
  private readonly handler: (payload: HandoffPayload, callCount: number) => Promise<AgentExecutionResult>;
  private calls = 0;

  constructor(
    config: AgentConfigEntry,
    handler: (payload: HandoffPayload, callCount: number) => Promise<AgentExecutionResult>,
  ) {
    super(config);
    this.handler = handler;
  }

  public async healthCheck(): Promise<AgentHealthStatus> {
    return {
      agent_id: this.id,
      healthy: this.config.enabled,
      latency_ms: 1,
      transport: this.config.transport,
      details: 'Mock adapter healthy',
      checked_at: new Date().toISOString(),
    };
  }

  public async execute(taskPayload: HandoffPayload): Promise<AgentExecutionResult> {
    this.calls += 1;
    const res = await this.handler(taskPayload, this.calls);
    if (res.status === 'handoff_requested' && res.handoff_request) {
      this.emitHandoffRequest(res.handoff_request);
    }
    return res;
  }

  public async cancel(_taskId: string): Promise<void> {
    // no-op
  }
}

function makeTempConfig(tempDir: string, overrides?: Partial<AgentsConfig>): AgentsConfig {
  return {
    version: '1.0.0',
    default_primary_agent: 'antigravity',
    fallback_chain: ['deepseek-harness', 'antigravity'],
    circuit_breaker: {
      max_hops: 4,
      execution_timeout_ms: 10_000,
      duplicate_error_threshold: 2,
      consecutive_tool_error_threshold: 3,
    },
    workspace_lock: {
      enabled: true,
      lock_file_name: '.maoh-lock.json',
      ttl_ms: 30_000,
      acquire_timeout_ms: 1_500,
      poll_interval_ms: 50,
    },
    observability: {
      log_dir: path.join(tempDir, 'logs'),
      audit_log_file: 'handoff-audit.jsonl',
      live_state_file: 'live-state.json',
      max_recent_events: 50,
    },
    agents: [
      {
        id: 'antigravity',
        name: 'Antigravity',
        kind: 'antigravity',
        enabled: true,
        priority: 100,
        capabilities: ['coding', 'ui', 'browser', 'mcp'],
        transport: 'mcp',
      },
      {
        id: 'deepseek-harness',
        name: 'DeepSeek Harness',
        kind: 'deepseek-harness',
        enabled: true,
        priority: 90,
        capabilities: ['reasoning', 'coding', 'debugging'],
        transport: 'cli',
      },
    ],
    ...overrides,
  };
}

test('E2E #1: Full bidirectional loop (Antigravity fails -> DeepSeek Harness takes over -> Reverse HTTP callback -> Antigravity finishes)', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maoh-e2e-1-'));
  const config = makeTempConfig(tempDir);
  const registry = new AdapterRegistry();

  // Antigravity: fails on attempt #1 (reasoning deadlock), succeeds on attempt #2 after DeepSeek provides algorithm patch
  const agyMock = new MockScriptedAdapter(config.agents[0], async (payload, callCount) => {
    if (callCount === 1) {
      return {
        status: 'failed',
        agent_id: 'antigravity',
        output: '',
        steps: ['Analyzed scheduler race condition', 'Attempted quick patch'],
        commands_executed: ['npm test'],
        error_logs: ['AssertionError: deadlock in async queue'],
        failure_reason: 'Complex concurrency proof stuck; delegating core algorithm fix to DeepSeek Harness.',
        duration_ms: 15,
      };
    }

    // Attempt #2: Verify DeepSeek's intermediate artifact and attempt history were passed back
    assert.equal(payload.hop_count, 2);
    assert.equal(payload.source_agent_id, 'deepseek-harness');
    assert.equal(payload.attempt_history.length, 2);
    assert.ok(
      payload.attempt_history[1].partial_output?.includes('Fixed deadlock in src/queue.ts'),
      'Expected DeepSeek intermediate output to be preserved in attempt_history',
    );

    fs.writeFileSync(path.join(tempDir, 'ui-verified.txt'), 'UI verified by Antigravity', 'utf8');
    return {
      status: 'completed',
      agent_id: 'antigravity',
      output: 'Verified DeepSeek algorithm patch in browser UI and passed all E2E checks.',
      steps: ['Reviewed DeepSeek patch', 'Verified UI rendering', 'All tests green'],
      commands_executed: ['npm run test:ui'],
      error_logs: [],
      modified_files: ['ui-verified.txt'],
      duration_ms: 20,
    };
  });

  // DeepSeek Harness: fixes the backend algorithm, then proactively calls the REAL HTTP reverse-handoff RPC server
  const dshMock = new MockScriptedAdapter(config.agents[1], async (payload) => {
    assert.equal(payload.hop_count, 1);
    assert.equal(payload.source_agent_id, 'antigravity');
    assert.ok(payload.callback_channel?.url, 'Callback RPC channel must be injected into payload');

    fs.writeFileSync(path.join(tempDir, 'queue.patch'), 'fixed deadlock', 'utf8');

    // Proactively call OrchestratorBus's local HTTP callback RPC endpoint!
    const res = await fetch(payload.callback_channel!.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${payload.callback_channel!.token}`,
      },
      body: JSON.stringify({
        task_id: payload.task_id,
        from_agent_id: 'deepseek-harness',
        target_agent_id: 'antigravity',
        reason: {
          category: 'capability_mismatch',
          summary: 'Algorithm deadlock fixed, but browser UI visual verification requires Antigravity.',
          expected_subtask: 'Run UI verification against the updated queue implementation.',
          required_capabilities: ['ui', 'browser'],
        },
        partial_output: 'Fixed deadlock in src/queue.ts using lock-free ring buffer.',
        modified_files: ['queue.patch'],
      }),
    });
    assert.equal(res.status, 202, 'Callback server must accept reverse handoff with HTTP 202');

    return {
      status: 'completed',
      agent_id: 'deepseek-harness',
      output: 'Fixed deadlock in src/queue.ts using lock-free ring buffer.',
      steps: ['Reproduced deadlock', 'Implemented ring buffer fix', 'Triggered reverse handoff via HTTP callback'],
      commands_executed: ['node --test queue.test.ts'],
      error_logs: [],
      modified_files: ['queue.patch'],
      duration_ms: 35,
    };
  });

  registry.register(agyMock, config.agents[0]);
  registry.register(dshMock, config.agents[1]);

  const bus = new OrchestratorBus(config, registry);
  try {
    const result = await bus.orchestrate({
      original_goal: 'Fix async queue deadlock and verify dashboard UI',
      project_path: tempDir,
      source_agent_id: 'antigravity',
      target_agent_id: 'antigravity',
    });

    assert.equal(result.status, 'completed');
    assert.equal(result.final_agent_id, 'antigravity');
    assert.equal(result.hop_count, 2);
    assert.equal(result.attempt_history.length, 3);
    assert.ok(result.modified_files.includes('queue.patch'));
    assert.ok(result.modified_files.includes('ui-verified.txt'));

    // Verify audit logs and live-state.json were persisted
    const liveState = bus.auditLogger.getLiveState();
    assert.equal(liveState.status, 'completed');
    assert.equal(liveState.hop_count, 2);
    const logs = bus.auditLogger.readRecentAuditLogs(50);
    assert.ok(logs.some((e) => e.event_type === 'reverse_handoff_received'));
    assert.ok(logs.some((e) => e.event_type === 'task_completed'));
  } finally {
    await bus.shutdown();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('E2E #2: Circuit breaker trips on max_hops and generates HumanInterventionReport', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maoh-e2e-2-'));
  const config = makeTempConfig(tempDir, {
    circuit_breaker: {
      max_hops: 3,
      execution_timeout_ms: 10_000,
      duplicate_error_threshold: 5,
      consecutive_tool_error_threshold: 3,
    },
  });
  const registry = new AdapterRegistry();

  registry.register(
    new MockScriptedAdapter(config.agents[0], async (_p, n) => ({
      status: 'failed',
      agent_id: 'antigravity',
      output: '',
      steps: [`AGY attempt ${n}`],
      commands_executed: [],
      error_logs: [`Unique AGY error variant alpha-${n}`],
      failure_reason: `AGY blocked on variant alpha-${n}`,
      duration_ms: 5,
    })),
    config.agents[0],
  );

  registry.register(
    new MockScriptedAdapter(config.agents[1], async (_p, n) => ({
      status: 'failed',
      agent_id: 'deepseek-harness',
      output: '',
      steps: [`DSH attempt ${n}`],
      commands_executed: [],
      error_logs: [`Unique DSH error variant beta-${n}`],
      failure_reason: `DSH blocked on variant beta-${n}`,
      duration_ms: 5,
    })),
    config.agents[1],
  );

  const bus = new OrchestratorBus(config, registry);
  try {
    const result = await bus.orchestrate({
      original_goal: 'Deploy to unreachable private VPC',
      project_path: tempDir,
      target_agent_id: 'antigravity',
    });

    assert.equal(result.status, 'needs_human_intervention');
    assert.equal(result.hop_count, 3);
    assert.ok(result.human_report);
    assert.match(result.human_report.tripped_reason, /Maximum handoff hops reached/);
    assert.equal(result.human_report.participating_agents.length, 2);
    assert.equal(result.human_report.attempt_history.length, 4);
  } finally {
    await bus.shutdown();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('E2E #3: Circuit breaker detects duplicate normalized errors early', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maoh-e2e-3-'));
  const config = makeTempConfig(tempDir);
  const registry = new AdapterRegistry();

  // Both agents hit the exact same root error (with different timestamps/line numbers)
  registry.register(
    new MockScriptedAdapter(config.agents[0], async () => ({
      status: 'failed',
      agent_id: 'antigravity',
      output: '',
      steps: ['Run build'],
      commands_executed: ['npm run build'],
      error_logs: ['2026-12-08T10:00:01Z Error: EACCES permission denied at file.ts:12:4'],
      failure_reason: 'Permission denied',
      duration_ms: 5,
    })),
    config.agents[0],
  );

  registry.register(
    new MockScriptedAdapter(config.agents[1], async () => ({
      status: 'failed',
      agent_id: 'deepseek-harness',
      output: '',
      steps: ['Run build'],
      commands_executed: ['npm run build'],
      error_logs: ['2026-12-08T10:00:09Z Error: EACCES permission denied at file.ts:98:11'],
      failure_reason: 'Permission denied',
      duration_ms: 5,
    })),
    config.agents[1],
  );

  const bus = new OrchestratorBus(config, registry);
  try {
    const result = await bus.orchestrate({
      original_goal: 'Build locked directory',
      project_path: tempDir,
      target_agent_id: 'antigravity',
    });

    assert.equal(result.status, 'needs_human_intervention');
    assert.ok(result.human_report);
    assert.match(result.human_report.tripped_reason, /Duplicate error detected/);
    assert.equal(result.hop_count, 1); // Stopped at hop 1 instead of wasting all 4 hops!
  } finally {
    await bus.shutdown();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('E2E #4: WorkspaceLockManager prevents concurrent writes across tasks', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maoh-e2e-4-'));
  const lockMgr = new WorkspaceLockManager({
    enabled: true,
    lock_file_name: '.maoh-lock.json',
    ttl_ms: 10_000,
    acquire_timeout_ms: 250,
    poll_interval_ms: 50,
  });

  try {
    const lockA = await lockMgr.acquire(tempDir, 'task-A', 'antigravity');
    assert.ok(lockA);
    assert.equal(lockMgr.inspect(tempDir)?.owner_agent_id, 'antigravity');

    await assert.rejects(
      () => lockMgr.acquire(tempDir, 'task-B', 'deepseek-harness'),
      /Failed to acquire workspace lock/,
    );

    lockMgr.release(tempDir, 'task-A', 'antigravity');
    assert.equal(lockMgr.inspect(tempDir), null);

    const lockB = await lockMgr.acquire(tempDir, 'task-B', 'deepseek-harness');
    assert.equal(lockB?.owner_agent_id, 'deepseek-harness');
    lockMgr.release(tempDir, 'task-B', 'deepseek-harness');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('E2E #5: Plug-and-play 3rd AI adapter via capability routing without modifying OrchestratorBus', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maoh-e2e-5-'));
  const thirdAgentCfg: AgentConfigEntry = {
    id: 'codex-cli',
    name: 'Codex CLI',
    kind: 'cli-generic',
    enabled: true,
    priority: 80,
    capabilities: ['security-audit', 'fuzzing'],
    transport: 'cli',
  };
  const config = makeTempConfig(tempDir);
  config.agents.push(thirdAgentCfg);

  const registry = new AdapterRegistry();
  registry.register(
    new MockScriptedAdapter(config.agents[0], async () => ({
      status: 'handoff_requested',
      agent_id: 'antigravity',
      output: '',
      steps: ['Identified fuzzing requirement'],
      commands_executed: [],
      error_logs: [],
      handoff_request: {
        task_id: 'task-3rd',
        from_agent_id: 'antigravity',
        reason: {
          category: 'capability_mismatch',
          summary: 'Need specialized fuzzing & security audit agent.',
          expected_subtask: 'Run fuzzing suite on parser.',
          required_capabilities: ['fuzzing', 'security-audit'],
        },
        timestamp: new Date().toISOString(),
      },
      duration_ms: 5,
    })),
    config.agents[0],
  );
  registry.register(
    new MockScriptedAdapter(config.agents[1], async () => ({
      status: 'completed',
      agent_id: 'deepseek-harness',
      output: 'Should not have been selected over specialized 3rd agent',
      steps: [],
      commands_executed: [],
      error_logs: [],
      duration_ms: 5,
    })),
    config.agents[1],
  );
  registry.register(
    new MockScriptedAdapter(thirdAgentCfg, async () => ({
      status: 'completed',
      agent_id: 'codex-cli',
      output: 'Fuzzing audit completed with 0 crashes.',
      steps: ['Ran fuzzing suite'],
      commands_executed: ['codex exec'],
      error_logs: [],
      duration_ms: 10,
    })),
    thirdAgentCfg,
  );

  const bus = new OrchestratorBus(config, registry);
  try {
    const result = await bus.orchestrate({
      task_id: 'task-3rd',
      original_goal: 'Fuzz-test binary parser',
      project_path: tempDir,
      target_agent_id: 'antigravity',
    });

    assert.equal(result.status, 'completed');
    assert.equal(result.final_agent_id, 'codex-cli');
    assert.equal(result.hop_count, 1);
  } finally {
    await bus.shutdown();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('E2E #6: Live MCP Server stdio handshake, tools/list, and local DeepSeek Harness health check', async () => {
  const pluginRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
  const serverPath = path.join(pluginRoot, 'src', 'mcp', 'server.ts');

  const child = spawn(process.execPath, [serverPath], {
    cwd: pluginRoot,
    env: {
      ...process.env,
      MAOH_CONFIG_PATH: path.join(pluginRoot, 'agents.config.json'),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses: Array<Record<string, unknown>> = [];
  let buffer = '';

  const waitForResponses = (expectedCount: number) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${expectedCount} MCP responses (got ${responses.length})`)), 5000);
      const onData = (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          responses.push(JSON.parse(line) as Record<string, unknown>);
          if (responses.length >= expectedCount) {
            clearTimeout(timer);
            child.stdout.off('data', onData);
            resolve();
          }
        }
      };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', onData);
    });

  try {
    const p = waitForResponses(3);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_registered_agents', arguments: {} } })}\n`);
    await p;

    const initResp = responses.find((r) => r.id === 1) as { result: { serverInfo: { name: string } } };
    assert.equal(initResp.result.serverInfo.name, 'multi-agent-handoff');

    const toolsResp = responses.find((r) => r.id === 2) as { result: { tools: Array<{ name: string }> } };
    const toolNames = toolsResp.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('delegate_to_peer_agent'));
    assert.ok(toolNames.includes('check_handoff_status'));

    const agentsResp = responses.find((r) => r.id === 3) as { result: { content: Array<{ text: string }> } };
    const parsedAgents = JSON.parse(agentsResp.result.content[0].text) as {
      agents: Array<{ id: string; health: { healthy: boolean; details: string } }>;
    };
    const dsh = parsedAgents.agents.find((a) => a.id === 'deepseek-harness');
    assert.ok(dsh, 'deepseek-harness should be registered');
    assert.equal(dsh.health.healthy, true, `Expected local DeepSeek Harness CLI to be healthy, got: ${dsh.health.details}`);
  } finally {
    child.kill('SIGTERM');
  }
});
