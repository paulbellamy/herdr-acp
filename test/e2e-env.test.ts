// End to end for environment forwarding, MCP handoff to a stdio-only kind, and the
// --on-exit close watchdog. These cover what a supervising client needs from the shim.

import {afterAll, beforeAll, describe, expect, test} from 'bun:test';
import {execFileSync} from 'node:child_process';
import {readFileSync, readdirSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {findHc, HcServer, ShimClient} from './harness.ts';

const bin = findHc();

function launched(home: string) {
  // Each session writes its own record into the shared test home; use the newest one.
  const files = readdirSync(home)
    .filter(f => /^fake-agent-.*\.json$/.test(f))
    .map(f => ({f, mtime: statSync(join(home, f)).mtimeMs}))
    .sort((a, b) => b.mtime - a.mtime);
  if (!files.length) throw new Error('the fake agent did not record its launch');
  return JSON.parse(readFileSync(join(home, files[0]!.f), 'utf8'));
}

describe.skipIf(!bin)('e2e: environment, MCP and lifecycle', () => {
  let server: HcServer;
  const shims: ShimClient[] = [];

  beforeAll(async () => {
    server = new HcServer(bin!);
    await server.start();
  });

  afterAll(async () => {
    await Promise.all(shims.map(s => s.close()));
    server?.stop();
  }, 30_000);

  const shim = async (args: string[], o: ConstructorParameters<typeof ShimClient>[2] = {}) => {
    const s = new ShimClient(server, args, o);
    shims.push(s);
    await s.agent.request('initialize', {protocolVersion: 1, clientCapabilities: {}});
    return s;
  };

  test("the agent inherits the forwarded variables and nothing else", async () => {
    const s = await shim(['--kind', 'gemini'], {env: {
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.x.pushInsteadOf',
      GIT_CONFIG_VALUE_0: 'https://', GH_TOKEN: 'gho_forwarded', UNLISTED_SECRET: 'nope',
    }});
    const {sessionId} = await s.agent.request('session/new', {cwd: server.home, mcpServers: []});
    const {env} = launched(server.home);
    expect(env).toMatchObject({
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.x.pushInsteadOf',
      GIT_CONFIG_VALUE_0: 'https://', GH_TOKEN: 'gho_forwarded',
    });
    expect(env.UNLISTED_SECRET).toBeUndefined();
    expect(s.stderr).not.toContain('gho_forwarded');
    expect(sessionId).toMatch(/^acp-/);
  }, 60_000);

  test('--forward-env replaces the default list', async () => {
    // Replacing the default list also replaces the harness's +PATH, so name PATH
    // explicitly or the fake agent binary would not be found.
    const s = await shim(['--kind', 'gemini', '--forward-env', 'MY_FLAG,PATH'], {env: {MY_FLAG: '1', GH_TOKEN: 'no'}});
    await s.agent.request('session/new', {cwd: server.home, mcpServers: []});
    const {env} = launched(server.home);
    expect(env.MY_FLAG).toBe('1');
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.PATH).toContain('test/fixtures/bin');
  }, 60_000);

  test('a stdio-only kind gets its MCP servers through a settings file and a wrapper', async () => {
    const s = await shim(['--kind', 'gemini']);
    const init = await s.agent.request('initialize', {protocolVersion: 1, clientCapabilities: {}});
    expect(init.agentCapabilities?.mcpCapabilities).toEqual({http: false, sse: false});
    await s.agent.request('session/new', {
      cwd: server.home,
      mcpServers: [{name: 'bridge', command: 'sh', args: ['-c', 'printf %s "$BRIDGE_TOKEN"'], env: [{name: 'BRIDGE_TOKEN', value: 'run-token'}]}],
    });
    const {env} = launched(server.home);
    const settings = JSON.parse(readFileSync(env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, 'utf8'));
    const wrapper = settings.mcpServers.bridge.command;
    expect(execFileSync(wrapper, {encoding: 'utf8'})).toBe('run-token');
    expect(readFileSync(env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, 'utf8')).not.toContain('run-token');
    expect(s.stderr).not.toContain('run-token');
  }, 60_000);

  describe('--on-exit close, under a client that kills the whole process group', () => {
    const exists = (id: string) => {
      try { server.json(['get', '--', id]); return true; } catch { return false; }
    };
    const gone = async (id: string) => {
      for (let i = 0; i < 60 && exists(id); i++) await new Promise(r => setTimeout(r, 250));
      expect(exists(id)).toBe(false);
    };
    const group = (s: ShimClient, signal: NodeJS.Signals) => {
      try { process.kill(-s.proc.pid!, signal); } catch { /* gone */ }
    };
    const started = async () => {
      const s = await shim(['--kind', 'gemini', '--on-exit', 'close'], {detached: true});
      const {sessionId} = await s.agent.request('session/new', {cwd: server.home, mcpServers: []});
      return {s, sessionId};
    };

    test('closes the terminal when stdin closes and the group gets SIGTERM, then SIGKILL', async () => {
      const {s, sessionId} = await started();
      s.proc.stdin!.end();
      group(s, 'SIGTERM');
      await new Promise(r => setTimeout(r, 1000));
      group(s, 'SIGKILL');
      await gone(sessionId);
    }, 60_000);

    test('closes the terminal even when the shim is SIGKILLed', async () => {
      const {s, sessionId} = await started();
      group(s, 'SIGKILL');
      await gone(sessionId);
    }, 60_000);
  });

  test('initialize fails, saying why, when hc is not reachable', async () => {
    const s = new ShimClient(server, ['--kind', 'gemini', '--hc-bin', '/nonexistent/hc']);
    shims.push(s);
    const e = await s.agent.request('initialize', {protocolVersion: 1, clientCapabilities: {}}).then(() => undefined, err => err);
    expect(String(e?.message)).toContain('hc is not reachable from herdr-acp');
    expect(String(e?.message)).toContain('hc binary not found');
  }, 30_000);
});