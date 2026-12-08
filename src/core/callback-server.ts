import http from 'node:http';
import crypto from 'node:crypto';
import type { CallbackChannelInfo, HandoffRequestEvent } from '../types/protocol.ts';

export type ReverseHandoffListener = (event: HandoffRequestEvent) => void;

/**
 * Lightweight localhost-only HTTP RPC server that allows peer agents (such as DeepSeek Harness)
 * to proactively push reverse-handoff requests back to the OrchestratorBus / Antigravity.
 */
export class HandoffCallbackServer {
  private server: http.Server | null = null;
  private token = '';
  private port = 0;
  private readonly listeners = new Set<ReverseHandoffListener>();
  private readonly pendingByTask = new Map<string, HandoffRequestEvent>();

  public async start(): Promise<CallbackChannelInfo> {
    if (this.server && this.port > 0) {
      return this.getChannelInfo();
    }

    this.token = crypto.randomBytes(24).toString('hex');
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address();
        if (addr && typeof addr === 'object') {
          this.port = addr.port;
        }
        resolve();
      });
    });

    return this.getChannelInfo();
  }

  public getChannelInfo(): CallbackChannelInfo {
    return {
      url: `http://127.0.0.1:${this.port}/handoff`,
      token: this.token,
      protocol: 'http_json_rpc',
    };
  }

  public onReverseHandoff(listener: ReverseHandoffListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public consumePendingForTask(taskId: string): HandoffRequestEvent | undefined {
    const found = this.pendingByTask.get(taskId);
    if (found) {
      this.pendingByTask.delete(taskId);
    }
    return found;
  }

  public async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => {
      this.server!.close(() => resolve());
    });
    this.server = null;
    this.port = 0;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method !== 'POST' || req.url !== '/handoff') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
      return;
    }

    const auth = req.headers.authorization ?? '';
    if (auth !== `Bearer ${this.token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    try {
      const body = await this.readBody(req);
      const parsed = JSON.parse(body) as Partial<HandoffRequestEvent>;
      if (!parsed.task_id || !parsed.from_agent_id || !parsed.reason) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing required fields: task_id, from_agent_id, reason' }));
        return;
      }

      const event: HandoffRequestEvent = {
        task_id: parsed.task_id,
        from_agent_id: parsed.from_agent_id,
        target_agent_id: parsed.target_agent_id,
        reason: parsed.reason,
        partial_output: parsed.partial_output,
        steps_taken: parsed.steps_taken ?? [],
        commands_executed: parsed.commands_executed ?? [],
        error_logs: parsed.error_logs ?? [],
        modified_files: parsed.modified_files ?? [],
        timestamp: new Date().toISOString(),
      };

      this.pendingByTask.set(event.task_id, event);
      for (const listener of this.listeners) {
        listener(event);
      }

      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ accepted: true, task_id: event.task_id }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  }

  private readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      let data = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        data += chunk;
        if (data.length > 2 * 1024 * 1024) {
          reject(new Error('Payload too large'));
          req.destroy();
        }
      });
      req.on('end', () => resolve(data));
      req.on('error', reject);
    });
  }
}
