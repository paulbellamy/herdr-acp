// Which of this process's environment variables a started agent inherits. hc launches agents
// from its own core, so nothing reaches them unless it is passed on explicitly.

export const DEFAULT_FORWARD_ENV = ['GIT_CONFIG_*', 'GH_TOKEN', 'GITHUB_TOKEN'];

// `NAME` matches exactly; `PREFIX*` matches every name starting with PREFIX.
export function forwardedEnv(source: NodeJS.ProcessEnv, patterns: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (patterns.some(p => (p.endsWith('*') ? name.startsWith(p.slice(0, -1)) : name === p))) env[name] = value;
  }
  return env;
}

export function parseForwardEnv(raw: string): string[] {
  const patterns = raw.split(',').map(p => p.trim()).filter(Boolean);
  for (const p of patterns) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*\*?$/.test(p)) throw new Error(`--forward-env: ${p} is not a variable name or NAME* prefix`);
  }
  return patterns;
}

// A leading `+` adds to the default list instead of replacing it.
export function forwardEnvList(raw: string | undefined): string[] {
  if (raw === undefined) return DEFAULT_FORWARD_ENV;
  return raw.startsWith('+') ? [...DEFAULT_FORWARD_ENV, ...parseForwardEnv(raw.slice(1))] : parseForwardEnv(raw);
}
