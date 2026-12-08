/**
 * Declarative configuration schema types for agents.config.json.
 */

export type AdapterKind =
  | 'antigravity'
  | 'deepseek-harness'
  | 'openai-compatible'
  | 'cli-generic';

export type TransportMode = 'mcp' | 'cli' | 'http' | 'stdio';

export interface AgentConfigEntry {
  id: string;
  name: string;
  kind: AdapterKind;
  enabled: boolean;
  priority: number;
  capabilities: string[];
  transport: TransportMode;
  timeout_ms?: number;

  /** CLI transport configuration (e.g. dsh.cmd, claude, codex, ollama) */
  cli?: {
    command: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;
    json_stream?: boolean;
    input_mode?: 'stdin' | 'arg';
  };

  /** HTTP / OpenAI-compatible transport configuration */
  http?: {
    base_url: string;
    endpoint?: string;
    model?: string;
    api_key?: string;
    api_key_env?: string;
    headers?: Record<string, string>;
    health_endpoint?: string;
  };

  /** Antigravity / MCP specific options */
  mcp?: {
    server_name?: string;
    tool_name?: string;
    reverse_queue_file?: string;
  };
}

export interface CircuitBreakerConfig {
  max_hops: number;
  execution_timeout_ms: number;
  duplicate_error_threshold: number;
  consecutive_tool_error_threshold: number;
}

export interface WorkspaceLockConfig {
  enabled: boolean;
  lock_file_name: string;
  ttl_ms: number;
  acquire_timeout_ms: number;
  poll_interval_ms: number;
}

export interface ObservabilityConfig {
  log_dir: string;
  audit_log_file: string;
  live_state_file: string;
  max_recent_events: number;
}

export interface AgentsConfig {
  version: string;
  default_primary_agent: string;
  fallback_chain: string[];
  circuit_breaker: CircuitBreakerConfig;
  workspace_lock: WorkspaceLockConfig;
  observability: ObservabilityConfig;
  agents: AgentConfigEntry[];
}
