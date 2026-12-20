// Spins up an isolated hc core and a herdr-acp process, and connects the official ACP SDK
// client to it. Fake agents in fixtures/ stand in for real coding agents.

import {type ChildProcess, execFileSync, spawn} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable, Writable} from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';

const ROOT = join(import.meta.dir, '..');
const FIXTURE_BIN = join(ROOT, 'test', 'fixtures', 'bin');

export function findHc(): string | undefined {
  const candidates = [process.env.HC_BIN, 'hc'].filter(Boolean) as string[];
  for (const c of candidates) {
    try { execFileSync(c, ['--version'], {stdio: 'ignore'}); return c; } catch { /* next */ }
  }
  return undefined;
}

export class HcServer {
  home: string;
  env: NodeJS.ProcessEnv;
  session: string;
  bin: string;

  constructor(bin: string) {
    this.bin = bin;
    this.home = mkdtempSync(join(tmpdir(), 'hacp-'));
    this.session = `acptest-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    this.env = {
      ...process.env,
      HOME: this.home,
      XDG_CONFIG_HOME: join(this.home, '.config'),
      HC_SESSION: this.session,
      HC_SOCKET: undefined,
      HC_TERMINAL_ID: undefined,
      SHELL: '/bin/bash',
      // hc starts agents from the core's environment; forward the test PATH so the
      // fake agent binaries win over anything installed on the machine.
      HERDR_ACP_FORWARD_ENV: '+PATH',
      PATH: `${FIXTURE_BIN}:${process.env.PATH}`,
    };
  }

  async start() {
    // `hc ls` starts the core on demand; wait until it answers.
    for (let i = 0; i < 100; i++) {
      try { this.json(['ls']); return; } catch { await new Promise(r => setTimeout(r, 100)); }
    }
    throw new Error('hc core did not come up');
  }

  cli(args: string[]): string {
    return execFileSync(this.bin, args, {env: this.env, encoding: 'utf8'});
  }

  json(args: string[]): any { return JSON.parse(this.cli(args)); }

  stop() {
    try { this.cli(['server', 'stop']); } catch { /* already gone */ }
    rmSync(this.home, {recursive: true, force: true});
  }
}

export type PermissionHandler = (req: acp.RequestPermissionRequest, signal: AbortSignal) => Promise<acp.RequestPermissionResponse>;

export class ShimClient {
  proc: ChildProcess;
  updates: acp.SessionNotification[] = [];
  permissions: acp.RequestPermissionRequest[] = [];
  stderr = '';
  onPermission: PermissionHandler = async () => ({outcome: {outcome: 'selected', optionId: 'allow'}});
  conn: acp.ClientConnection;

  // `env` adds to the hc core's environment; `detached` gives the shim its own process group
  // so a test can kill it the way a client that tears down a whole group does.
  constructor(server: HcServer, args: string[], o: {env?: NodeJS.ProcessEnv; detached?: boolean} = {}) {
    const entry = process.env.SHIM_ENTRY ?? join(ROOT, 'src', 'main.ts');
    this.proc = spawn('node', [entry, '--hc-bin', server.bin, '--session', server.session, '-v', ...args], {
      env: {...server.env, ...o.env}, stdio: ['pipe', 'pipe', 'pipe'], detached: o.detached,
    });
    this.proc.stderr!.on('data', d => { this.stderr += d; if (process.env.SHIM_LOG) process.stderr.write(d); });
    const stream = acp.ndJsonStream(Writable.toWeb(this.proc.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(this.proc.stdout!) as unknown as ReadableStream<Uint8Array>);
    this.conn = acp.client({name: 'herdr-acp-test'})
      .onNotification(acp.methods.client.session.update, ({params}) => { this.updates.push(params); })
      .onRequest(acp.methods.client.session.requestPermission, ({params, signal}) => {
        this.permissions.push(params);
        return this.onPermission(params, signal);
      })
      .connect(stream);
  }

  get agent() { return this.conn.agent; }

  text(sessionId: string, from = 0): string {
    return this.updates.slice(from).filter(u => u.sessionId === sessionId && u.update.sessionUpdate === 'agent_message_chunk')
      .map(u => (u.update as any).content.text).join('');
  }

  async close() {
    this.proc.stdin!.end();
    await new Promise<void>(r => {
      if (this.proc.exitCode !== null || this.proc.signalCode !== null) r();
      else this.proc.once('exit', () => r());
    });
  }
}