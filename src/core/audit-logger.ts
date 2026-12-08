import fs from 'node:fs';
import path from 'node:path';
import type { ObservabilityConfig } from '../types/config.ts';
import type { AuditLogEntry, LiveOrchestrationState } from '../types/protocol.ts';

/**
 * Persists structured JSONL orchestration audit logs and a lightweight live-state.json
 * snapshot consumed by the Antigravity status panel & CLI diagnostics.
 */
export class AuditLogger {
  private readonly logDir: string;
  private readonly auditPath: string;
  private readonly liveStatePath: string;
  private readonly maxRecentEvents: number;
  private state: LiveOrchestrationState;

  constructor(config: ObservabilityConfig) {
    this.logDir = config.log_dir;
    this.auditPath = path.join(this.logDir, config.audit_log_file);
    this.liveStatePath = path.join(this.logDir, config.live_state_file);
    this.maxRecentEvents = config.max_recent_events || 30;
    fs.mkdirSync(this.logDir, { recursive: true });

    this.state = this.loadLiveState() ?? {
      status: 'idle',
      hop_count: 0,
      max_hops: 4,
      updated_at: new Date().toISOString(),
      recent_events: [],
    };
  }

  public getAuditLogPath(): string {
    return this.auditPath;
  }

  public getLiveStatePath(): string {
    return this.liveStatePath;
  }

  public append(entry: AuditLogEntry): void {
    fs.mkdirSync(this.logDir, { recursive: true });
    fs.appendFileSync(this.auditPath, `${JSON.stringify(entry)}\n`, 'utf8');

    const recent = [...this.state.recent_events, entry].slice(-this.maxRecentEvents);
    this.state = {
      ...this.state,
      task_id: entry.task_id,
      hop_count: entry.hop_count,
      max_hops: entry.max_hops,
      updated_at: entry.timestamp,
      recent_events: recent,
    };
    this.flushLiveState();
  }

  public updateLiveState(patch: Partial<LiveOrchestrationState>): void {
    this.state = {
      ...this.state,
      ...patch,
      updated_at: new Date().toISOString(),
    };
    this.flushLiveState();
  }

  public getLiveState(): LiveOrchestrationState {
    return this.loadLiveState() ?? this.state;
  }

  public readRecentAuditLogs(limit = 50): AuditLogEntry[] {
    if (!fs.existsSync(this.auditPath)) {
      return [];
    }
    const lines = fs
      .readFileSync(this.auditPath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
    const slice = lines.slice(-limit);
    const entries: AuditLogEntry[] = [];
    for (const line of slice) {
      try {
        entries.push(JSON.parse(line) as AuditLogEntry);
      } catch {
        // skip malformed line
      }
    }
    return entries;
  }

  private loadLiveState(): LiveOrchestrationState | null {
    try {
      if (!fs.existsSync(this.liveStatePath)) return null;
      return JSON.parse(fs.readFileSync(this.liveStatePath, 'utf8')) as LiveOrchestrationState;
    } catch {
      return null;
    }
  }

  private flushLiveState(): void {
    fs.mkdirSync(this.logDir, { recursive: true });
    const tmpPath = `${this.liveStatePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.liveStatePath);
  }
}
