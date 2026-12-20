// End to end for the claude kind: the transcript adapter should turn fake Claude Code's
// session file into structured ACP updates (text, plan, tool calls) while the turn runs.

import {afterAll, beforeAll, describe, expect, test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {findHc, HcServer, ShimClient} from './harness.ts';

const bin = findHc();

describe.skipIf(!bin)('e2e: claude transcript adapter', () => {
  let server: HcServer;
  let shim: ShimClient;
  let sessionId: string;
  const arrivals: number[] = [];

  beforeAll(async () => {
    server = new HcServer(bin!);
    await server.start();
    shim = new ShimClient(server, ['--kind', 'claude']);
    const push = shim.updates.push.bind(shim.updates);
    shim.updates.push = (...u) => { arrivals.push(Date.now()); return push(...u); };
    await shim.agent.request('initialize', {protocolVersion: 1, clientCapabilities: {}});
  });

  afterAll(async () => {
    await shim?.close();
    server?.stop();
  });

  test('advertises MCP passthrough for claude', async () => {
    const r = await shim.agent.request('initialize', {protocolVersion: 1, clientCapabilities: {}});
    expect(r.agentCapabilities?.mcpCapabilities).toEqual({http: true, sse: true});
  });

  test('session/new passes a pinned session id and the MCP servers to claude', async () => {
    const r = await shim.agent.request('session/new', {
      cwd: server.home,
      mcpServers: [
        {name: 'files', command: 'npx', args: ['files-mcp'], env: [{name: 'TOKEN', value: 't'}]},
        {type: 'http', name: 'web', url: 'https://example.com/mcp', headers: [{name: 'Authorization', value: 'Bearer x'}]},
      ],
    });
    sessionId = r.sessionId;
    const mcp = JSON.parse(readFileSync(join(server.home, 'fake-claude-mcp.json'), 'utf8'));
    expect(mcp).toEqual({mcpServers: {
      files: {command: 'npx', args: ['files-mcp'], env: {TOKEN: 't'}},
      web: {type: 'http', url: 'https://example.com/mcp', headers: {Authorization: 'Bearer x'}},
    }});
    const t = server.json(['get', '--', sessionId]);
    expect(t.argv).toContain('--session-id');
    expect(t.labels['herdr-acp.kind']).toBe('claude');
  }, 30_000);

  test('a turn streams text, a plan, and a tool call with its result', async () => {
    const from = shim.updates.length;
    const r = await shim.agent.request('session/prompt', {sessionId, prompt: [{type: 'text', text: 'hello'}]});
    const done = Date.now();
    expect(r.stopReason).toBe('end_turn');
    const ups = shim.updates.slice(from).map(u => u.update);
    expect(shim.text(sessionId, from)).toBe('Let me check.\n\ndone: hello');
    expect(ups.find(u => u.sessionUpdate === 'plan')).toMatchObject({entries: [{content: 'Say hi', status: 'in_progress', priority: 'medium'}]});
    const call = ups.find(u => u.sessionUpdate === 'tool_call') as any;
    expect(call).toMatchObject({title: 'Say hi', kind: 'execute', status: 'in_progress', rawInput: {command: 'echo hi'}});
    expect(ups.find(u => u.sessionUpdate === 'tool_call_update' && (u as any).toolCallId === call.toolCallId))
      .toMatchObject({status: 'completed', content: [{type: 'content', content: {type: 'text', text: 'hi'}}]});
    // structured output replaces the screen mirror
    expect(ups.filter(u => u.sessionUpdate === 'tool_call').length).toBe(1);
    // and it streamed: the first update arrived well before the turn ended
    expect(done - arrivals[from]).toBeGreaterThan(500);
  }, 30_000);

  test('the permission request points at the pending tool call; rejection fails it', async () => {
    const from = shim.updates.length;
    shim.permissions.length = 0;
    shim.onPermission = async () => ({outcome: {outcome: 'selected', optionId: 'reject'}});
    const r = await shim.agent.request('session/prompt', {sessionId, prompt: [{type: 'text', text: 'approve this'}]});
    expect(r.stopReason).toBe('end_turn');
    const call = shim.updates.slice(from).map(u => u.update).find(u => u.sessionUpdate === 'tool_call') as any;
    expect(shim.permissions[0].toolCall.toolCallId).toBe(call.toolCallId);
    expect(shim.permissions[0].toolCall.title).toBe('Say hi');
    expect(JSON.stringify(shim.permissions[0].toolCall.content)).toContain('Do you want to proceed?');
    const result = shim.updates.slice(from).map(u => u.update)
      .find(u => u.sessionUpdate === 'tool_call_update' && (u as any).toolCallId === call.toolCallId);
    expect(result).toMatchObject({status: 'failed'});
  }, 30_000);

  test('session/close kills the terminal', async () => {
    await shim.agent.request('session/close', {sessionId});
    expect(() => server.json(['get', '--', sessionId])).toThrow();
  }, 30_000);
});