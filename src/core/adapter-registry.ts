import type { AgentConfigEntry, AgentsConfig } from '../types/config.ts';
import type { AgentHealthStatus } from '../types/protocol.ts';
import type { IAgentAdapter } from '../adapters/base-adapter.ts';
import { AntigravityAdapter } from '../adapters/antigravity-adapter.ts';
import { DeepSeekHarnessAdapter } from '../adapters/deepseek-harness-adapter.ts';
import { CustomAgentAdapter } from '../adapters/custom-agent-adapter.ts';

export type AdapterFactory = (entry: AgentConfigEntry, dataDir: string) => IAgentAdapter;

/**
 * Dynamic registry mapping agent IDs -> IAgentAdapter instances.
 * New adapter kinds can be registered via registerFactory() or instantiated automatically
 * from agents.config.json.
 */
export class AdapterRegistry {
  private readonly adapters = new Map<string, IAgentAdapter>();
  private readonly configs = new Map<string, AgentConfigEntry>();
  private readonly factories = new Map<string, AdapterFactory>();

  constructor() {
    this.registerFactory('antigravity', (entry, dataDir) => new AntigravityAdapter(entry, dataDir));
    this.registerFactory('deepseek-harness', (entry) => new DeepSeekHarnessAdapter(entry));
    this.registerFactory('openai-compatible', (entry) => new CustomAgentAdapter(entry));
    this.registerFactory('cli-generic', (entry) => new CustomAgentAdapter(entry));
  }

  public registerFactory(kind: string, factory: AdapterFactory): void {
    this.factories.set(kind, factory);
  }

  public loadFromConfig(config: AgentsConfig): void {
    for (const entry of config.agents) {
      const factory = this.factories.get(entry.kind);
      if (!factory) {
        throw new Error(`No adapter factory registered for kind "${entry.kind}" (agent id="${entry.id}")`);
      }
      const adapter = factory(entry, config.observability.log_dir);
      this.register(adapter, entry);
    }
  }

  public register(adapter: IAgentAdapter, entry?: AgentConfigEntry): void {
    this.adapters.set(adapter.id, adapter);
    if (entry) {
      this.configs.set(adapter.id, entry);
    } else if (!this.configs.has(adapter.id)) {
      this.configs.set(adapter.id, {
        id: adapter.id,
        name: adapter.name,
        kind: 'cli-generic',
        enabled: true,
        priority: 50,
        capabilities: [...adapter.capabilities],
        transport: 'cli',
      });
    }
  }

  public get(agentId: string): IAgentAdapter | undefined {
    return this.adapters.get(agentId);
  }

  public getConfig(agentId: string): AgentConfigEntry | undefined {
    return this.configs.get(agentId);
  }

  public listAll(): Array<{ adapter: IAgentAdapter; config: AgentConfigEntry }> {
    return Array.from(this.adapters.entries()).map(([id, adapter]) => ({
      adapter,
      config: this.configs.get(id)!,
    }));
  }

  public listEnabled(): Array<{ adapter: IAgentAdapter; config: AgentConfigEntry }> {
    return this.listAll()
      .filter((item) => item.config.enabled)
      .sort((a, b) => b.config.priority - a.config.priority);
  }

  public async checkAllHealth(): Promise<AgentHealthStatus[]> {
    const entries = this.listAll();
    return Promise.all(entries.map(({ adapter }) => adapter.healthCheck()));
  }
}
