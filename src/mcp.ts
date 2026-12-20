// Handing ACP's MCP servers to an agent hc starts. Only arguments and the terminal's environment
// reach it, so each kind gets its servers through whatever launch-time config it reads. For kinds that take
// stdio servers only, every server becomes a private wrapper script that sets its environment
// and execs it: tokens then stay out of argv and out of config files the agent may print.

import {chmodSync, statSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import type {McpServer} from '@agentclientprotocol/sdk';
import type {Env} from './hc.ts';

export type McpLaunch = {args: string[]; env: Env};
export type McpWiring = {
  http: boolean; // whether the kind takes http/sse servers as well as stdio ones
  launch: (servers: McpServer[], dir: string, log: (msg: string) => void) => McpLaunch;
};

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

function write(path: string, content: string, mode: number) {
  writeFileSync(path, content, {mode});
  chmodSync(path, mode);
}

// Config keys the agents accept: letters, digits, `_` and `-`, unique.
function keys(servers: McpServer[]): string[] {
  const seen = new Set<string>();
  return servers.map(s => {
    const base = s.name.replace(/[^A-Za-z0-9_-]/g, '_') || 'mcp';
    let key = base;
    for (let n = 2; seen.has(key); n++) key = `${base}_${n}`;
    seen.add(key);
    return key;
  });
}

// One executable per stdio server: `exec command args` with its environment exported.
export function stdioWrappers(servers: McpServer[], dir: string, log: (msg: string) => void): {key: string; path: string}[] {
  const names = keys(servers);
  const out: {key: string; path: string}[] = [];
  servers.forEach((s, i) => {
    if (!('command' in s)) {
      log(`skipping MCP server ${s.name}: this kind takes stdio servers only`);
      return;
    }
    const exports = s.env.flatMap(e => {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(e.name)) return [`export ${e.name}=${quote(e.value)}`];
      log(`MCP server ${s.name}: skipping variable ${JSON.stringify(e.name)}, not a valid name`);
      return [];
    });
    const path = join(dir, `mcp-${names[i]}.sh`);
    write(path, ['#!/bin/sh', ...exports, `exec ${[s.command, ...s.args].map(quote).join(' ')}`, ''].join('\n'), 0o700);
    out.push({key: names[i]!, path});
  });
  return out;
}

// gemini ignores a system settings file under a directory others can write to.
function sharedAncestor(path: string): string | undefined {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    try { if (statSync(dir).mode & 0o022) return dir; } catch { return undefined; }
    if (dirname(dir) === dir) return undefined;
  }
}

// ACP's server list in the shape `claude --mcp-config` takes.
export function claudeMcpConfig(servers: McpServer[]) {
  const mcpServers: Record<string, unknown> = {};
  for (const s of servers) {
    if ('type' in s && (s.type === 'http' || s.type === 'sse')) {
      mcpServers[s.name] = {type: s.type, url: s.url, headers: Object.fromEntries(s.headers.map(h => [h.name, h.value]))};
    } else if ('command' in s) {
      mcpServers[s.name] = {command: s.command, args: s.args, env: Object.fromEntries(s.env.map(e => [e.name, e.value]))};
    }
  }
  return {mcpServers};
}

export const WIRING: Record<string, McpWiring> = {
  claude: {
    http: true,
    launch(servers, dir) {
      const path = join(dir, 'mcp.json');
      write(path, JSON.stringify(claudeMcpConfig(servers)), 0o600);
      return {args: ['--mcp-config', path], env: {}};
    },
  },
  codex: {
    http: false,
    launch(servers, dir, log) {
      const args = stdioWrappers(servers, dir, log).flatMap(w => ['-c', `mcp_servers.${w.key}.command=${JSON.stringify(w.path)}`]);
      return {args, env: {}};
    },
  },
  opencode: {
    http: false,
    launch(servers, dir, log) {
      const mcp = Object.fromEntries(stdioWrappers(servers, dir, log).map(w => [w.key, {type: 'local', command: [w.path], enabled: true}]));
      const path = join(dir, 'opencode.json');
      write(path, JSON.stringify({$schema: 'https://opencode.ai/config.json', mcp}), 0o600);
      return {args: [], env: {OPENCODE_CONFIG: path}};
    },
  },
  gemini: {
    http: false,
    launch(servers, dir, log) {
      const mcpServers = Object.fromEntries(stdioWrappers(servers, dir, log).map(w => [w.key, {command: w.path}]));
      const path = join(dir, 'gemini-settings.json');
      write(path, JSON.stringify({mcpServers}), 0o600);
      const shared = sharedAncestor(path);
      if (shared) log(`gemini will skip its MCP settings: ${shared} is writable by others; set XDG_RUNTIME_DIR or TMPDIR to a private directory`);
      return {args: [], env: {GEMINI_CLI_SYSTEM_SETTINGS_PATH: path}};
    },
  },
  copilot: {
    http: false,
    launch(servers, dir, log) {
      const mcpServers = Object.fromEntries(stdioWrappers(servers, dir, log).map(w => [w.key, {type: 'local', command: w.path, args: [], tools: ['*']}]));
      const path = join(dir, 'copilot-mcp.json');
      write(path, JSON.stringify({mcpServers}), 0o600);
      return {args: ['--additional-mcp-config', `@${path}`], env: {}};
    },
  },
};
