import fs from 'node:fs';
import path from 'node:path';
import type { AgentsConfig } from '../types/config.ts';

const ENV_VAR_PATTERN = /\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g;

function expandEnvValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(ENV_VAR_PATTERN, (_match, varName: string, fallback?: string) => {
      const envVal = process.env[varName];
      if (envVal !== undefined && envVal !== '') {
        return envVal;
      }
      return fallback ?? '';
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => expandEnvValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = expandEnvValue(v);
    }
    return out;
  }
  return value;
}

export function resolvePluginRoot(startDir?: string): string {
  if (process.env.PLUGIN_ROOT && fs.existsSync(process.env.PLUGIN_ROOT)) {
    return process.env.PLUGIN_ROOT;
  }
  if (startDir && fs.existsSync(path.join(startDir, 'agents.config.json'))) {
    return startDir;
  }
  // Walk up from current file's directory (src/core -> plugin root)
  const moduleDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  return path.resolve(moduleDir, '..', '..');
}

export function loadAgentsConfig(configPath?: string): { config: AgentsConfig; configPath: string; pluginRoot: string } {
  const pluginRoot = resolvePluginRoot(configPath ? path.dirname(configPath) : undefined);
  const resolvedPath =
    configPath ??
    process.env.MAOH_CONFIG_PATH ??
    path.join(pluginRoot, 'agents.config.json');

  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`agents.config.json not found at ${resolvedPath}`);
  }

  const raw = fs.readFileSync(resolvedPath, 'utf8');
  const parsed = JSON.parse(raw) as AgentsConfig;
  const expanded = expandEnvValue(parsed) as AgentsConfig;

  validateConfig(expanded);

  // Resolve relative log_dir against PLUGIN_DATA or pluginRoot
  if (!path.isAbsolute(expanded.observability.log_dir)) {
    const baseDataDir = process.env.PLUGIN_DATA || pluginRoot;
    expanded.observability.log_dir = path.resolve(baseDataDir, expanded.observability.log_dir);
  }

  return { config: expanded, configPath: resolvedPath, pluginRoot };
}

function validateConfig(config: AgentsConfig): void {
  if (!Array.isArray(config.agents) || config.agents.length === 0) {
    throw new Error('Invalid agents.config.json: "agents" must be a non-empty array.');
  }
  const ids = new Set<string>();
  for (const agent of config.agents) {
    if (!agent.id || !agent.name || !agent.kind) {
      throw new Error(`Invalid agent config entry: missing id, name, or kind (${JSON.stringify(agent)})`);
    }
    if (ids.has(agent.id)) {
      throw new Error(`Duplicate agent id in agents.config.json: "${agent.id}"`);
    }
    ids.add(agent.id);
  }
  if (!config.circuit_breaker || config.circuit_breaker.max_hops < 1) {
    throw new Error('Invalid agents.config.json: circuit_breaker.max_hops must be >= 1.');
  }
}
