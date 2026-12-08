import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { WorkspaceLockConfig } from '../types/config.ts';
import type { WorkspaceContext } from '../types/protocol.ts';

export interface LockRecord {
  task_id: string;
  owner_agent_id: string;
  pid: number;
  acquired_at: string;
  expires_at: string;
}

/**
 * Atomic cross-process workspace file lock + git diff/status snapshot helper.
 * Ensures Antigravity and DeepSeek Harness never concurrently write to the same repo.
 */
export class WorkspaceLockManager {
  private readonly config: WorkspaceLockConfig;

  constructor(config: WorkspaceLockConfig) {
    this.config = config;
  }

  private getLockPath(projectPath: string): string {
    return path.join(projectPath, this.config.lock_file_name);
  }

  public async acquire(projectPath: string, taskId: string, ownerAgentId: string): Promise<LockRecord | null> {
    if (!this.config.enabled || !projectPath || !fs.existsSync(projectPath)) {
      return null;
    }

    const lockPath = this.getLockPath(projectPath);
    const deadline = Date.now() + this.config.acquire_timeout_ms;

    while (Date.now() <= deadline) {
      const now = Date.now();
      const record: LockRecord = {
        task_id: taskId,
        owner_agent_id: ownerAgentId,
        pid: process.pid,
        acquired_at: new Date(now).toISOString(),
        expires_at: new Date(now + this.config.ttl_ms).toISOString(),
      };

      try {
        const fd = fs.openSync(lockPath, 'wx');
        try {
          fs.writeFileSync(fd, JSON.stringify(record, null, 2), 'utf8');
        } finally {
          fs.closeSync(fd);
        }
        return record;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') {
          throw err;
        }
        // Check whether existing lock is expired or owned by the same task
        const existing = this.readLock(lockPath);
        if (existing) {
          const isExpired = Date.parse(existing.expires_at) <= Date.now();
          if (isExpired) {
            this.safeUnlink(lockPath);
            continue;
          }
          // Transfer/re-acquire if same task is hopping to a new agent sequentially
          if (existing.task_id === taskId && existing.pid === process.pid) {
            fs.writeFileSync(lockPath, JSON.stringify(record, null, 2), 'utf8');
            return record;
          }
        } else {
          // Corrupt/empty lock file
          this.safeUnlink(lockPath);
          continue;
        }
      }

      await new Promise((resolve) => setTimeout(resolve, this.config.poll_interval_ms));
    }

    const holder = this.readLock(lockPath);
    throw new Error(
      `Failed to acquire workspace lock at ${lockPath} within ${this.config.acquire_timeout_ms}ms. ` +
        `Currently held by agent=${holder?.owner_agent_id ?? 'unknown'} task=${holder?.task_id ?? 'unknown'}.`,
    );
  }

  public release(projectPath: string, taskId: string, ownerAgentId?: string): void {
    if (!this.config.enabled || !projectPath) {
      return;
    }
    const lockPath = this.getLockPath(projectPath);
    const existing = this.readLock(lockPath);
    if (!existing) {
      return;
    }
    if (existing.task_id === taskId && (!ownerAgentId || existing.owner_agent_id === ownerAgentId)) {
      this.safeUnlink(lockPath);
    }
  }

  public inspect(projectPath: string): LockRecord | null {
    if (!projectPath) return null;
    return this.readLock(this.getLockPath(projectPath));
  }

  private readLock(lockPath: string): LockRecord | null {
    try {
      if (!fs.existsSync(lockPath)) return null;
      return JSON.parse(fs.readFileSync(lockPath, 'utf8')) as LockRecord;
    } catch {
      return null;
    }
  }

  private safeUnlink(lockPath: string): void {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore race
    }
  }

  /**
   * Collects git branch, modified files, and truncated git diff for traceable handoffs.
   */
  public captureWorkspaceSnapshot(projectPath: string, extraRelevantFiles: string[] = []): WorkspaceContext {
    const context: WorkspaceContext = {
      project_path: projectPath,
      relevant_files: Array.from(new Set(extraRelevantFiles)),
      modified_files: [],
    };

    if (!projectPath || !fs.existsSync(projectPath)) {
      return context;
    }

    try {
      const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: projectPath,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000,
      }).trim();
      if (branch) context.git_branch = branch;

      const statusOut = execFileSync('git', ['status', '--porcelain'], {
        cwd: projectPath,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000,
      });

      const modified = statusOut
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.includes(this.config.lock_file_name))
        .map((line) => line.slice(3).trim());

      context.modified_files = modified;
      context.relevant_files = Array.from(new Set([...context.relevant_files, ...modified]));

      const diffOut = execFileSync('git', ['diff', '--unified=3'], {
        cwd: projectPath,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 4000,
        maxBuffer: 1024 * 1024,
      });

      if (diffOut.trim()) {
        context.git_diff = diffOut.length > 12000 ? `${diffOut.slice(0, 12000)}\n...[truncated]` : diffOut;
      }
    } catch {
      // Not a git repository or git unavailable — degrade gracefully
    }

    return context;
  }
}
