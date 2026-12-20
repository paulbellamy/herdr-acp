// End to end: official ACP SDK client -> herdr-acp (node) -> real hc core -> fake agent.
// Skipped when no hc binary is available (set HC_BIN to point at one).

import {afterAll, beforeAll, describe, expect, test} from 'bun:test';
import {findHc, HcServer, ShimClient} from './harness.ts';

const bin = findHc();
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

describe.skipIf(!bin)('e2e against hc', () => {
  let server: HcServer;
  let shim: ShimClient;
  let sessionId: string;

  beforeAll(async () => {
    server = new HcServer(bin!);
    await server.start();
    shim = new ShimClient(server, ['--kind', 'gemini']);
  });

  afterAll(async () => {
    await shim?.close();
    server?.stop();
  });

  const prompt = (text: string) => shim.agent.request('session/prompt', {sessionId, prompt: [{type: 'text', text}]});

  test('initialize advertises session list/resume/close', async () => {
    const r = await shim.agent.request('initialize', {protocolVersion: 1, clientCapabilities: {}});
    expect(r.protocolVersion).toBe(1);
    expect(r.agentInfo?.name).toBe('herdr-acp');
    expect(r.agentCapabilities?.sessionCapabilities).toEqual({list: {}, resume: {}, close: {}});
  });

  test('session/new starts a named terminal', async () => {
    const r = await shim.agent.request('session/new', {cwd: server.home, mcpServers: []});
    sessionId = r.sessionId;
    expect(sessionId).toMatch(/^acp-[0-9a-f]{8}$/);
    const t = server.json(['get', '--', sessionId]);
    expect(t.name).toBe(sessionId);
    expect(t.labels['herdr-acp']).toBe('1');
    expect(t.status.state).toMatch(/idle|done/);
  }, 30_000);

  test('session/list includes it', async () => {
    const r = await shim.agent.request('session/list', {});
    expect(r.sessions.map(s => s.sessionId)).toContain(sessionId);
  });

  test('prompt: the answer comes back as message text, with a live terminal view', async () => {
    const from = shim.updates.length;
    const r = await prompt('hello there');
    expect(r.stopReason).toBe('end_turn');
    const text = shim.text(sessionId, from);
    expect(text).toContain('echo: hello there');
    expect(text).toContain('all done');
    expect(text).toBe('echo: hello there\nall done');
    const live = shim.updates.slice(from).filter(u => u.update.sessionUpdate === 'tool_call');
    expect(live.length).toBe(1);
  }, 30_000);

  test('blocked status becomes a permission request; allow sends enter', async () => {
    const from = shim.updates.length;
    shim.permissions.length = 0;
    const r = await prompt('please approve this');
    expect(r.stopReason).toBe('end_turn');
    expect(shim.permissions.length).toBe(1);
    const content = JSON.stringify(shim.permissions[0].toolCall.content);
    expect(content).toContain('Allow execution of: fake_tool?');
    expect(shim.text(sessionId, from)).toContain('tool approved');
  }, 30_000);

  test('reject sends esc', async () => {
    const from = shim.updates.length;
    shim.onPermission = async () => ({outcome: {outcome: 'selected', optionId: 'reject'}});
    const r = await prompt('approve again');
    expect(r.stopReason).toBe('end_turn');
    expect(shim.text(sessionId, from)).toContain('tool denied');
  }, 30_000);

  test('a dialog answered inside hc withdraws the permission request', async () => {
    const from = shim.updates.length;
    let withdrawn = false;
    shim.onPermission = (_req, signal) => new Promise(resolve => {
      // a human answers in the hc TUI instead of the ACP client
      setTimeout(() => server.cli(['keys', '--', sessionId, 'enter']), 500);
      signal.addEventListener('abort', () => { withdrawn = true; resolve({outcome: {outcome: 'cancelled'}}); });
    });
    const r = await prompt('approve from hc');
    expect(r.stopReason).toBe('end_turn');
    expect(shim.text(sessionId, from)).toContain('tool approved');
    expect(withdrawn).toBe(true);
    shim.onPermission = async () => ({outcome: {outcome: 'selected', optionId: 'allow'}});
  }, 30_000);

  test('session/cancel interrupts the agent and the turn stops as cancelled', async () => {
    const from = shim.updates.length;
    const turn = prompt('slow task');
    await sleep(2000);
    await shim.agent.notify('session/cancel', {sessionId});
    const r = await turn;
    expect(r.stopReason).toBe('cancelled');
    expect(shim.text(sessionId, from)).toContain('interrupted');
    expect(server.json(['get', '--', sessionId]).status.state).toMatch(/idle|done/);
  }, 30_000);

  test('a second shim can resume the running agent', async () => {
    const other = new ShimClient(server, ['--kind', 'gemini']);
    try {
      await other.agent.request('initialize', {protocolVersion: 1, clientCapabilities: {}});
      await other.agent.request('session/resume', {sessionId, cwd: server.home});
      const r = await other.agent.request('session/prompt', {sessionId, prompt: [{type: 'text', text: 'from another client'}]});
      expect(r.stopReason).toBe('end_turn');
      expect(other.text(sessionId)).toContain('echo: from another client');
      await other.agent.request('session/close', {sessionId}); // not owned by this shim: forgets it, kills nothing
      expect(server.json(['get', '--', sessionId]).name).toBe(sessionId);
    } finally {
      await other.close();
    }
  }, 30_000);

  test('session/close kills the terminal it created', async () => {
    await shim.agent.request('session/close', {sessionId});
    expect(() => server.json(['get', '--', sessionId])).toThrow();
    expect(shim.agent.request('session/prompt', {sessionId, prompt: [{type: 'text', text: 'x'}]})).rejects.toThrow();
  }, 30_000);
});