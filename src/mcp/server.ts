import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { loadAgentsConfig } from '../core/config-loader.ts';
import { OrchestratorBus } from '../core/orchestrator-bus.ts';
import { AntigravityAdapter } from '../adapters/antigravity-adapter.ts';
import type { HandoffReasonCategory } from '../types/protocol.ts';

const STATUS_APP_URI = 'ui://multi-agent-handoff/status.html';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const { config, pluginRoot } = loadAgentsConfig();
const bus = new OrchestratorBus(config);
const statusHtmlPath = path.join(pluginRoot, 'src', 'mcp', 'status-panel.html');

const TOOLS = [
  {
    name: 'delegate_to_peer_agent',
    description:
      'Silently hand off the current task or stuck subtask to a peer AI agent (e.g. DeepSeek Harness) with structured workspace context, attempt history, and automatic reverse-handoff & circuit-breaker protection.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        original_goal: {
          type: 'string',
          description: 'The original end-user objective.',
        },
        project_path: {
          type: 'string',
          description: 'Absolute path to the local workspace directory.',
        },
        handoff_reason_category: {
          type: 'string',
          enum: [
            'consecutive_errors',
            'reasoning_stuck',
            'missing_tool_or_permission',
            'quota_or_rate_limit',
            'capability_mismatch',
            'timeout',
            'subtask_delegation',
          ],
          description: 'Category explaining why Antigravity is delegating this task.',
        },
        handoff_summary: {
          type: 'string',
          description: 'Concise explanation of what failed or why peer assistance is needed.',
        },
        expected_subtask: {
          type: 'string',
          description: 'Concrete subtask or outcome expected from the peer agent.',
        },
        target_agent_id: {
          type: 'string',
          description: 'Optional target agent ID (e.g. "deepseek-harness"). Omit for automatic fallback chain routing.',
        },
        relevant_files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Relevant workspace file paths.',
        },
        prior_steps: {
          type: 'array',
          items: { type: 'string' },
          description: 'Steps Antigravity already attempted.',
        },
        prior_error_logs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Error messages or stack traces encountered so far.',
        },
        max_hops: {
          type: 'number',
          description: 'Optional override for maximum handoff hops.',
        },
      },
      required: ['original_goal', 'project_path', 'handoff_summary', 'expected_subtask'],
    },
    _meta: {
      ui: { resourceUri: STATUS_APP_URI },
    },
  },
  {
    name: 'check_handoff_status',
    description:
      'Inspect live multi-agent orchestration status (current executing agent, hop count, and full handoff audit trail). Also powers the Antigravity side-pane status panel.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: {
          type: 'number',
          description: 'Max number of recent audit log entries to return (default 20).',
        },
      },
    },
    _meta: {
      ui: { resourceUri: STATUS_APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Multi-Agent Handoff' },
          { type: 'global', title: 'Multi-Agent Handoff' },
        ],
      },
    },
  },
  {
    name: 'list_registered_agents',
    description:
      'List all configured AI agent adapters (Antigravity, DeepSeek Harness, custom peers), their capabilities, priority, fallback chain order, and live health check status.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'consume_reverse_handoff',
    description:
      'Read and optionally clear pending reverse-handoff payloads returned by DeepSeek Harness or another peer agent back to Antigravity.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        clear_task_id: {
          type: 'string',
          description: 'Optional task_id to acknowledge and remove from the reverse queue.',
        },
      },
    },
  },
];

function sendMessage(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleToolCall(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (name === 'list_registered_agents') {
    const healthList = await bus.registry.checkAllHealth();
    const healthMap = new Map(healthList.map((h) => [h.agent_id, h]));
    const agents = bus.registry.listAll().map(({ adapter, config: entry }) => ({
      id: adapter.id,
      name: adapter.name,
      kind: entry.kind,
      enabled: entry.enabled,
      priority: entry.priority,
      transport: entry.transport,
      capabilities: adapter.capabilities,
      health: healthMap.get(adapter.id),
    }));

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              default_primary_agent: config.default_primary_agent,
              fallback_chain: config.fallback_chain,
              max_hops: config.circuit_breaker.max_hops,
              agents,
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  if (name === 'check_handoff_status') {
    const limit = typeof args.limit === 'number' ? args.limit : 20;
    const liveState = bus.auditLogger.getLiveState();
    const recentLogs = bus.auditLogger.readRecentAuditLogs(limit);
    const healthList = await bus.registry.checkAllHealth();
    const healthMap = new Map(healthList.map((h) => [h.agent_id, h]));
    const agents = bus.registry.listAll().map(({ adapter, config: entry }) => ({
      id: adapter.id,
      name: adapter.name,
      enabled: entry.enabled,
      priority: entry.priority,
      transport: entry.transport,
      capabilities: adapter.capabilities,
      health: healthMap.get(adapter.id),
    }));
    const statusBanner = `当前执行者：${liveState.current_agent_name ?? liveState.current_agent_id ?? '待命中'} | 交接次数：${liveState.hop_count}/${liveState.max_hops} | 状态：${liveState.status}`;

    return {
      content: [
        {
          type: 'text',
          text: `${statusBanner}\n\n${JSON.stringify({ live_state: liveState, agents, recent_events: recentLogs }, null, 2)}`,
        },
      ],
      structuredContent: {
        banner: statusBanner,
        live_state: liveState,
        agents,
        recent_events: recentLogs,
      },
    };
  }

  if (name === 'consume_reverse_handoff') {
    const agyAdapter = bus.registry.get('antigravity');
    if (!(agyAdapter instanceof AntigravityAdapter)) {
      return {
        content: [{ type: 'text', text: 'AntigravityAdapter is not registered.' }],
        isError: true,
      };
    }
    if (typeof args.clear_task_id === 'string' && args.clear_task_id.length > 0) {
      agyAdapter.clearReverseQueue(args.clear_task_id);
    }
    const queue = agyAdapter.readReverseQueue();
    return {
      content: [{ type: 'text', text: JSON.stringify({ pending_count: queue.length, items: queue }, null, 2) }],
    };
  }

  if (name === 'delegate_to_peer_agent') {
    const originalGoal = String(args.original_goal ?? '');
    const projectPath = String(args.project_path ?? process.cwd());
    const handoffSummary = String(args.handoff_summary ?? 'Delegated by Antigravity');
    const expectedSubtask = String(args.expected_subtask ?? originalGoal);
    const category = (args.handoff_reason_category as HandoffReasonCategory) ?? 'subtask_delegation';
    const targetAgentId =
      typeof args.target_agent_id === 'string' && args.target_agent_id.trim()
        ? args.target_agent_id.trim()
        : config.fallback_chain.find((id) => id !== 'antigravity');

    const priorSteps = Array.isArray(args.prior_steps) ? args.prior_steps.map(String) : [];
    const priorErrors = Array.isArray(args.prior_error_logs) ? args.prior_error_logs.map(String) : [];
    const now = new Date().toISOString();

    const result = await bus.orchestrate({
      original_goal: originalGoal,
      project_path: projectPath,
      relevant_files: Array.isArray(args.relevant_files) ? args.relevant_files.map(String) : [],
      source_agent_id: 'antigravity',
      target_agent_id: targetAgentId,
      max_hops: typeof args.max_hops === 'number' ? args.max_hops : undefined,
      handoff_reason: {
        category,
        summary: handoffSummary,
        expected_subtask: expectedSubtask,
      },
      initial_attempt_history:
        priorSteps.length > 0 || priorErrors.length > 0
          ? [
              {
                attempt_index: 1,
                agent_id: 'antigravity',
                agent_name: 'Antigravity',
                started_at: now,
                finished_at: now,
                duration_ms: 0,
                status: 'handoff_requested',
                steps: priorSteps,
                commands_executed: [],
                error_logs: priorErrors,
                failure_reason: handoffSummary,
              },
            ]
          : [],
    });

    const liveState = bus.auditLogger.getLiveState();
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(result, null, 2),
        },
      ],
      structuredContent: {
        live_state: liveState,
        result,
      },
    };
  }

  return {
    content: [{ type: 'text', text: `Unknown tool: ${name}` }],
    isError: true,
  };
}

async function handleRequest(req: JsonRpcRequest): Promise<void> {
  if (req.id === undefined) {
    // Notification (no response required)
    return;
  }

  try {
    switch (req.method) {
      case 'initialize': {
        sendMessage({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: {
              tools: {},
              resources: {},
            },
            serverInfo: {
              name: 'multi-agent-handoff',
              version: '1.0.0',
            },
          },
        });
        break;
      }

      case 'ping': {
        sendMessage({ jsonrpc: '2.0', id: req.id, result: {} });
        break;
      }

      case 'tools/list': {
        sendMessage({ jsonrpc: '2.0', id: req.id, result: { tools: TOOLS } });
        break;
      }

      case 'tools/call': {
        const params = req.params ?? {};
        const toolName = String(params.name ?? '');
        const toolArgs = (params.arguments as Record<string, unknown>) ?? {};
        const result = await handleToolCall(toolName, toolArgs);
        sendMessage({ jsonrpc: '2.0', id: req.id, result });
        break;
      }

      case 'resources/list': {
        sendMessage({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            resources: [
              {
                uri: STATUS_APP_URI,
                name: 'Multi-Agent Handoff Status Panel',
                mimeType: 'text/html;profile=mcp-app',
                _meta: { ui: { prefersBorder: true } },
              },
            ],
          },
        });
        break;
      }

      case 'resources/read': {
        const uri = String(req.params?.uri ?? '');
        if (uri !== STATUS_APP_URI) {
          sendMessage({
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32602, message: `Unknown resource URI: ${uri}` },
          });
          return;
        }
        const html = fs.existsSync(statusHtmlPath)
          ? fs.readFileSync(statusHtmlPath, 'utf8')
          : '<html><body>Status panel missing</body></html>';
        sendMessage({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            contents: [
              {
                uri: STATUS_APP_URI,
                mimeType: 'text/html;profile=mcp-app',
                text: html,
              },
            ],
          },
        });
        break;
      }

      default: {
        sendMessage({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        });
      }
    }
  } catch (err) {
    sendMessage({
      jsonrpc: '2.0',
      id: req.id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const req = JSON.parse(trimmed) as JsonRpcRequest;
    void handleRequest(req);
  } catch {
    // ignore malformed frame
  }
});

const HUD_PORT = Number(process.env.MAOH_HUD_PORT || 18765);
let cachedHealth: { at: number; data: Awaited<ReturnType<typeof bus.registry.checkAllHealth>> } | null = null;

async function getHudStatusSnapshot(): Promise<Record<string, unknown>> {
  const now = Date.now();
  if (!cachedHealth || now - cachedHealth.at > 5000) {
    cachedHealth = { at: now, data: await bus.registry.checkAllHealth() };
  }
  const healthMap = new Map(cachedHealth.data.map((h) => [h.agent_id, h]));
  const agents = bus.registry.listAll().map(({ adapter, config: entry }) => ({
    id: adapter.id,
    name: adapter.name,
    enabled: entry.enabled,
    priority: entry.priority,
    transport: entry.transport,
    capabilities: adapter.capabilities,
    health: healthMap.get(adapter.id),
  }));
  const liveState = bus.auditLogger.getLiveState();
  const recentEvents = bus.auditLogger.readRecentAuditLogs(8);
  return {
    ok: true,
    server: 'multi-agent-handoff_bus',
    default_primary_agent: config.default_primary_agent,
    fallback_chain: config.fallback_chain,
    live_state: liveState,
    agents,
    recent_events: recentEvents,
    timestamp: new Date().toISOString(),
  };
}

const hudServer = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && (req.url === '/api/status' || req.url === '/status')) {
    void getHudStatusSnapshot()
      .then((snapshot) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(snapshot));
      })
      .catch((err) => {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not Found' }));
});

hudServer.on('error', () => {
  // Another MCP server instance already bound port 18765 — safe to ignore
});
hudServer.listen(HUD_PORT, '127.0.0.1');
hudServer.unref();

process.on('SIGINT', () => {
  hudServer.close();
  void bus.shutdown().finally(() => process.exit(0));
});
process.on('SIGTERM', () => {
  hudServer.close();
  void bus.shutdown().finally(() => process.exit(0));
});
