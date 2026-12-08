/**
 * Core protocol definitions for Multi-Agent Orchestration & Autonomous Handoff.
 * Every handoff between Antigravity, DeepSeek Harness, and custom peer agents
 * MUST use these standardized structures.
 */

export type HandoffReasonCategory =
  | 'consecutive_errors'
  | 'reasoning_stuck'
  | 'missing_tool_or_permission'
  | 'quota_or_rate_limit'
  | 'capability_mismatch'
  | 'timeout'
  | 'subtask_delegation'
  | 'reverse_escalation';

export interface CodeSnippet {
  file_path: string;
  start_line?: number;
  end_line?: number;
  content: string;
}

export interface WorkspaceContext {
  project_path: string;
  relevant_files: string[];
  git_branch?: string;
  git_diff?: string;
  modified_files?: string[];
  code_snippets?: CodeSnippet[];
}

export interface AttemptRecord {
  attempt_index: number;
  agent_id: string;
  agent_name: string;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  status: 'succeeded' | 'failed' | 'handoff_requested' | 'timed_out' | 'cancelled';
  steps: string[];
  commands_executed: string[];
  error_logs: string[];
  failure_reason?: string;
  partial_output?: string;
  modified_files?: string[];
}

export interface HandoffReason {
  category: HandoffReasonCategory;
  summary: string;
  expected_subtask: string;
  required_capabilities?: string[];
}

export interface CallbackChannelInfo {
  url: string;
  token: string;
  protocol: 'http_json_rpc';
}

export interface HandoffPayload {
  task_id: string;
  original_goal: string;
  workspace_context: WorkspaceContext;
  attempt_history: AttemptRecord[];
  handoff_reason: HandoffReason;
  hop_count: number;
  max_hops: number;
  source_agent_id: string;
  target_agent_id?: string;
  metadata?: Record<string, unknown>;
  callback_channel?: CallbackChannelInfo;
}

export interface HandoffRequestEvent {
  task_id: string;
  from_agent_id: string;
  target_agent_id?: string;
  reason: HandoffReason;
  partial_output?: string;
  steps_taken?: string[];
  commands_executed?: string[];
  error_logs?: string[];
  modified_files?: string[];
  timestamp: string;
}

export interface AgentHealthStatus {
  agent_id: string;
  healthy: boolean;
  latency_ms: number;
  transport: string;
  details?: string;
  checked_at: string;
}

export interface AgentExecutionResult {
  status: 'completed' | 'failed' | 'handoff_requested' | 'timed_out' | 'cancelled';
  agent_id: string;
  output: string;
  steps: string[];
  commands_executed: string[];
  error_logs: string[];
  failure_reason?: string;
  modified_files?: string[];
  handoff_request?: HandoffRequestEvent;
  session_id?: string;
  duration_ms: number;
}

export interface HumanInterventionReport {
  task_id: string;
  original_goal: string;
  tripped_reason: string;
  total_hops: number;
  max_hops: number;
  participating_agents: string[];
  blockers: string[];
  modified_files: string[];
  attempt_history: AttemptRecord[];
  recommended_next_steps: string[];
  generated_at: string;
}

export interface OrchestrationResult {
  status: 'completed' | 'needs_human_intervention' | 'cancelled';
  task_id: string;
  final_agent_id: string;
  hop_count: number;
  max_hops: number;
  final_output: string;
  attempt_history: AttemptRecord[];
  modified_files: string[];
  human_report?: HumanInterventionReport;
  duration_ms: number;
}

export interface LiveOrchestrationState {
  status: 'idle' | 'running' | 'completed' | 'needs_human_intervention';
  task_id?: string;
  original_goal?: string;
  current_agent_id?: string;
  current_agent_name?: string;
  hop_count: number;
  max_hops: number;
  last_handoff_reason?: string;
  updated_at: string;
  recent_events: AuditLogEntry[];
}

export interface AuditLogEntry {
  timestamp: string;
  task_id: string;
  event_type:
    | 'task_started'
    | 'agent_executing'
    | 'handoff_triggered'
    | 'reverse_handoff_received'
    | 'workspace_locked'
    | 'workspace_unlocked'
    | 'circuit_breaker_tripped'
    | 'task_completed'
    | 'error';
  from_agent?: string;
  to_agent?: string;
  hop_count: number;
  max_hops: number;
  summary: string;
  modified_files?: string[];
  details?: Record<string, unknown>;
}
