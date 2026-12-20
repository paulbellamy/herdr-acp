// Thin typed wrapper over the `hc` CLI (herdr-core). Every call is one CLI process.
// hc resolves the core socket from HC_SESSION the same way a human's shell would,
// and its JSON output is the public automation surface.

import {execFile} from 'node:child_process';
import {accessSync, constants} from 'node:fs';
import {homedir} from 'node:os';
import {delimiter, join} from 'node:path';

export type AgentStatus = 'idle' | 'working' | 'done' | 'blocked' | 'error' | 'unknown';
export const SETTLED: AgentStatus[] = ['idle', 'done', 'blocked', 'error'];

export type Env = Record<string, string>;
export type HcStatus = {state?: string; kind?: string | null; app?: string; title?: string; msg?: string};
export type Terminal = {
  address: string;
  name?: string | null;
  argv: string[];
  cwd: string;
  state: 'live' | 'finished';
  status?: HcStatus | null;
  turn?: number;
  title?: string;
  foreground?: {cwd?: string; name?: string; argv?: string[]} | null;
  exit_code?: number | null;
  finished_ms?: number | null;
  labels?: Record<string, string>;
};
export type AgentInfo = {
  name: string; // session id (terminal name or address)
  target: string; // terminal address used for reads/writes
  kind: string;
  agent_status: AgentStatus;
  turn: number;
  cwd: string;
  title: string;
  statusKind?: string | null;
};
export type WaitResult = {
  terminal: string;
  ended: boolean;
  reason: string;
  status?: string | null;
  turn?: number;
  exit_code?: number | null;
  output?: string | null;
};
export type SendResult = {
  started?: boolean | null;
  status?: string | null;
  turn?: number;
  wait?: WaitResult | null;
};
export type ReadResult = {text: string; complete: boolean; how: string; why?: string | null};

export class HcError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export type HcOptions = {
  bin?: string;
  session?: string;
  machine?: string;
  log?: (msg: string) => void;
};

// hc's installer puts it in ~/.local/bin, which a background service's PATH often leaves out.
export function defaultHcBin(env: NodeJS.ProcessEnv = process.env): string {
  if (env.HC_BIN_PATH) return env.HC_BIN_PATH;
  const executable = (path: string) => { try { accessSync(path, constants.X_OK); return true; } catch { return false; } };
  if ((env.PATH ?? '').split(delimiter).some(dir => dir && executable(join(dir, 'hc')))) return 'hc';
  const local = join(env.HOME || homedir(), '.local', 'bin', 'hc');
  return executable(local) ? local : 'hc';
}

export class Hc {
  bin: string;
  session?: string;
  machine?: string;
  log: (msg: string) => void;

  constructor(opts: HcOptions = {}) {
    this.bin = opts.bin ?? defaultHcBin();
    this.session = opts.session;
    this.machine = opts.machine;
    this.log = opts.log ?? (() => {});
  }

  private env(): NodeJS.ProcessEnv {
    const env = {...process.env};
    if (this.session) env.HC_SESSION = this.session;
    return env;
  }

  run(args: string[], signal?: AbortSignal): Promise<string> {
    // Environment assignments can carry tokens; keep their names, never their values.
    const shown = args.map(a => {
      const env = a.match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
      if (env) return `${env[1]}=…`;
      return a.length > 100 ? a.slice(0, 97) + '...' : a;
    });
    this.log(`$ hc ${shown.join(' ')}`);
    return new Promise((resolve, reject) => {
      execFile(this.bin, args, {env: this.env(), signal, maxBuffer: 64 * 1024 * 1024}, (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        if ((err as any).name === 'AbortError') return reject(err);
        reject(parseError(stderr, stdout, err));
      });
    });
  }

  async json(args: string[], signal?: AbortSignal): Promise<any> {
    // Global `--json` must precede a `--` separator: anything after it is positional.
    const dash = args.indexOf('--');
    const withJson = dash === -1 ? [...args, '--json'] : [...args.slice(0, dash), '--json', ...args.slice(dash)];
    const out = await this.run(withJson, signal);
    try {
      return JSON.parse(out);
    } catch {
      throw new HcError('bad_output', `could not parse hc output: ${out.slice(0, 300)}`);
    }
  }

  async listTerminals(signal?: AbortSignal): Promise<Terminal[]> {
    const r = await this.json(['ls'], signal);
    const summaries = (r.terminals ?? []) as Terminal[];
    // `hc ls` is a compact summary; `get` carries labels, argv, cwd and full status.
    return Promise.all(summaries.map(async s => {
      try { return await this.get(s.address, signal); }
      catch { return s; } // it exited between ls and get
    }));
  }

  async get(target: string, signal?: AbortSignal): Promise<Terminal> {
    return await this.json(['get', target], signal);
  }

  async runTerminal(o: {name: string; cwd: string; argv: string[]; env?: Env; labels?: Record<string, string>; outliveParent?: boolean}): Promise<Terminal> {
    const args = ['run', '--bg', '--name', o.name, '--cwd', o.cwd];
    if (o.outliveParent) args.push('--outlive-parent');
    else args.push('--no-parent');
    args.push('--no-notify');
    if (this.machine) args.push('--on', this.machine);
    for (const [k, v] of Object.entries(o.labels ?? {})) args.push('--label', `${k}=${v}`);
    // hc has no --env flag: set variables through env(1) in the spawned argv.
    const env = Object.entries(o.env ?? {}).map(([k, v]) => `${k}=${v}`);
    args.push('--', ...(env.length ? ['env', ...env, ...o.argv] : o.argv));
    return await this.json(args);
  }

  async send(target: string, text: string, o: {wait?: boolean; timeoutMs?: number; force?: boolean} = {}, signal?: AbortSignal): Promise<SendResult> {
    const args = ['send'];
    if (o.wait) args.push('--wait');
    if (o.force) args.push('--force');
    if (o.timeoutMs) args.push('--timeout', String(Math.max(1, Math.ceil(o.timeoutMs / 1000))));
    args.push('--', target, text);
    return await this.json(args, signal);
  }

  async wait(target: string, o: {timeoutMs?: number} = {}, signal?: AbortSignal): Promise<WaitResult> {
    const args = ['wait'];
    if (o.timeoutMs) args.push('--timeout', String(Math.max(1, Math.ceil(o.timeoutMs / 1000))));
    args.push('--', target);
    return await this.json(args, signal);
  }

  async keys(target: string, keys: string[]): Promise<any> {
    return await this.json(['keys', '--', target, ...keys]);
  }

  async read(target: string, o: {lines?: number} = {}, signal?: AbortSignal): Promise<ReadResult> {
    return await this.json(['read', '--lines', String(o.lines ?? 0), '--', target], signal);
  }

  async kill(target: string): Promise<any> {
    return await this.json(['kill', '--', target]);
  }

  async rm(target: string): Promise<any> {
    return await this.json(['rm', '--', target]);
  }

  async interrupt(target: string, timeoutMs = 10_000): Promise<any> {
    return await this.json(['interrupt', '--timeout', String(Math.max(1, Math.ceil(timeoutMs / 1000))), '--', target]);
  }

  async version(): Promise<string> {
    return (await this.run(['--version'])).trim();
  }
}

export function agentStatus(t: Terminal): AgentStatus {
  if (t.state === 'finished') return 'done';
  const s = t.status?.state;
  if (s === 'idle' || s === 'working' || s === 'done' || s === 'blocked' || s === 'error') return s;
  return 'unknown';
}

export function toAgentInfo(t: Terminal, kind?: string): AgentInfo {
  return {
    name: t.name ?? t.address,
    target: t.address,
    kind: kind ?? t.argv?.[0]?.split(/[\\/]/).pop() ?? 'agent',
    agent_status: agentStatus(t),
    turn: t.turn ?? 0,
    cwd: t.foreground?.cwd ?? t.cwd ?? '',
    title: t.title ?? '',
    statusKind: t.status?.kind,
  };
}

function parseError(stderr: string, stdout: string, err: Error): HcError {
  for (const text of [stdout, stderr]) {
    for (const line of text.split('\n').reverse()) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const msg = JSON.parse(trimmed);
        if (msg?.error) return new HcError(msg.error.kind ?? msg.error.code ?? 'cli_error', msg.error.message ?? trimmed);
      } catch { /* try next line */ }
    }
  }
  if ((err as any).code === 'ENOENT') return new HcError('hc_not_found', `hc binary not found (${(err as any).path ?? 'hc'}); set --hc-bin or HC_BIN_PATH`);
  const text = (stderr || stdout).trim();
  return new HcError('cli_error', text || err.message);
}