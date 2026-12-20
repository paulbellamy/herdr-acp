import {afterAll, describe, expect, test} from 'bun:test';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {VERSION} from '../src/agent.ts';
import {extractResponse, insertions} from '../src/diff.ts';
import {DEFAULT_FORWARD_ENV, forwardedEnv, forwardEnvList, parseForwardEnv} from '../src/env.ts';
import {defaultHcBin} from '../src/hc.ts';
import {Peer, RpcError} from '../src/jsonrpc.ts';
import {profile} from '../src/kinds.ts';
import {INLINE_LIMIT, PromptRenderer} from '../src/prompt.ts';
import {describeTool, entryToUpdates, newTranscriptState} from '../src/sources/claude.ts';

describe('package metadata', () => {
  test('the CLI version is the package.json version', () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf8'));
    expect(VERSION).toBe(pkg.version);
  });
});

describe('screen diff', () => {
  test('insertions finds what was added between known lines', () => {
    expect(insertions(['a', 'b', 'c'], ['a', 'b', 'x', 'y', 'c'])).toEqual([{start: 2, lines: ['x', 'y'], replaced: 0}]);
  });

  test('history that scrolled off the top is not output', () => {
    const before = ['old1', 'old2', '> ', 'status: 1k tokens'].join('\n');
    const after = ['old2', '> fix it', 'Working…', 'fixed it', '> ', 'status: 1k tokens'].join('\n');
    expect(extractResponse(before, after, 'fix it')).toBe('Working…\nfixed it');
  });

  test('a rewritten status bar at the bottom is chrome', () => {
    const before = ['$ agent', '> ', '── 1k tokens ──'].join('\n');
    const after = ['$ agent', '> hi', 'hello!', '> ', '── 2k tokens ──'].join('\n');
    expect(extractResponse(before, after, 'hi')).toBe('hello!');
  });

  test('box borders and decoration lines are stripped', () => {
    const before = '> \n';
    const after = ['> q', '╭────────╮', '│ answer │', '╰────────╯', '> '].join('\n');
    expect(extractResponse(before, after, 'q')).toBe('answer');
  });

  test('an answer that repeats the prompt keeps the repeat', () => {
    expect(extractResponse('> ', ['> say ok', 'say ok', '> '].join('\n'), 'say ok')).toBe('say ok');
  });

  test('multi-line prompts are not echoed back', () => {
    const after = ['> line one', 'line two', 'reply'].join('\n');
    expect(extractResponse('', after, 'line one\nline two')).toBe('reply');
  });
});

describe('prompt rendering', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hacp-prompt-'));
  const r = new PromptRenderer(dir);
  afterAll(() => rmSync(dir, {recursive: true, force: true}));

  test('text and file links read as one sentence', () => {
    expect(r.render([{type: 'text', text: 'look at'}, {type: 'resource_link', uri: 'file:///src/a%20b.ts', name: 'a b.ts'}, {type: 'text', text: 'please'}]))
      .toBe('look at /src/a b.ts please');
  });

  test('small embedded files are inlined, big ones spilled to disk', () => {
    const small = r.render([{type: 'text', text: 'see'}, {type: 'resource', resource: {uri: 'file:///x.md', text: 'hello'}}]);
    expect(small).toBe('see\n<context uri="file:///x.md">\nhello\n</context>');
    const big = 'z'.repeat(INLINE_LIMIT + 1);
    const out = r.render([{type: 'resource', resource: {uri: 'file:///big.txt', text: big}}]);
    const path = out.match(/saved to (\S+)\)/)![1];
    expect(readFileSync(path, 'utf8')).toBe(big);
  });

  test('images are written out with the right extension', () => {
    const out = r.render([{type: 'text', text: 'what is this'}, {type: 'image', mimeType: 'image/png', data: Buffer.from('png!').toString('base64')}]);
    const path = out.match(/attached at (\S+)\)/)![1];
    expect(path.endsWith('.png')).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('png!');
  });
});

describe('claude transcript mapping', () => {
  test('text, thinking, tool use and results', () => {
    const st = newTranscriptState();
    const ups = [
      {type: 'user', message: {content: 'my prompt'}},
      {type: 'assistant', message: {content: [{type: 'thinking', thinking: 'hmm'}]}},
      {type: 'assistant', message: {content: [{type: 'text', text: 'one'}]}},
      {type: 'assistant', message: {content: [{type: 'tool_use', id: 't1', name: 'Read', input: {file_path: '/a.ts', offset: 10}}]}},
      {type: 'user', message: {content: [{type: 'tool_result', tool_use_id: 't1', content: [{type: 'text', text: 'file body'}]}]}},
      {type: 'assistant', message: {content: [{type: 'text', text: 'two'}]}},
      {type: 'assistant', isSidechain: true, message: {content: [{type: 'text', text: 'subagent noise'}]}},
    ].flatMap(e => entryToUpdates(e, st));
    expect(ups).toEqual([
      {sessionUpdate: 'agent_thought_chunk', content: {type: 'text', text: 'hmm'}},
      {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'one'}},
      {sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read /a.ts', kind: 'read', status: 'in_progress', rawInput: {file_path: '/a.ts', offset: 10}, locations: [{path: '/a.ts', line: 10}]},
      {sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{type: 'content', content: {type: 'text', text: 'file body'}}]},
      {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: '\n\ntwo'}},
    ]);
  });

  test('edits carry a diff that the result does not overwrite', () => {
    const st = newTranscriptState();
    const [call] = entryToUpdates({type: 'assistant', message: {content: [{type: 'tool_use', id: 'e', name: 'Edit', input: {file_path: '/f', old_string: 'a', new_string: 'b'}}]}}, st);
    expect((call as any).content).toEqual([{type: 'diff', path: '/f', oldText: 'a', newText: 'b'}]);
    const [ok] = entryToUpdates({type: 'user', message: {content: [{type: 'tool_result', tool_use_id: 'e', content: 'edited'}]}}, st);
    expect(ok).toEqual({sessionUpdate: 'tool_call_update', toolCallId: 'e', status: 'completed'});
  });

  test('failed results are marked failed', () => {
    const st = newTranscriptState();
    entryToUpdates({type: 'assistant', message: {content: [{type: 'tool_use', id: 'b', name: 'Bash', input: {command: 'rm -rf /'}}]}}, st);
    const [res] = entryToUpdates({type: 'user', message: {content: [{type: 'tool_result', tool_use_id: 'b', content: 'denied', is_error: true}]}}, st);
    expect(res).toMatchObject({status: 'failed', content: [{type: 'content', content: {type: 'text', text: 'denied'}}]});
  });

  test('tool titles', () => {
    expect(describeTool('Bash', {command: 'ls'}).title).toBe('`ls`');
    expect(describeTool('Grep', {pattern: 'foo', path: 'src'})).toMatchObject({title: 'grep "foo" src', kind: 'search'});
    expect(describeTool('mcp__github__create_issue', {}).title).toBe('github: create_issue');
  });
});

describe('kinds', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hacp-kinds-'));
  afterAll(() => rmSync(dir, {recursive: true, force: true}));
  const log: string[] = [];
  const stdio = {name: 'bridge', command: 'sh', args: ['-c', 'printf "%s|%s" "$TOKEN" "$1"', 'x', "it's"], env: [{name: 'TOKEN', value: "t'k $x"}]};
  const http = {type: 'http' as const, name: 'web', url: 'https://example.com/mcp', headers: [{name: 'Authorization', value: 'Bearer x'}]};

  test('claude pins a session id unless the user resumes one', () => {
    const claude = profile('claude');
    expect(claude.launchArgs!({sessionUuid: 'u', userArgs: []})).toEqual(['--session-id', 'u']);
    expect(claude.launchArgs!({sessionUuid: 'u', userArgs: ['--resume', 'x']})).toEqual([]);
  });

  test('claude takes stdio and http servers in one --mcp-config file', () => {
    const claude = profile('claude');
    expect(claude.mcp!.http).toBe(true);
    const r = claude.mcp!.launch([stdio, http], dir, m => log.push(m));
    expect(r).toEqual({args: ['--mcp-config', join(dir, 'mcp.json')], env: {}});
    expect(JSON.parse(readFileSync(join(dir, 'mcp.json'), 'utf8')).mcpServers.web).toEqual({type: 'http', url: http.url, headers: {Authorization: 'Bearer x'}});
    expect(statSync(join(dir, 'mcp.json')).mode & 0o777).toBe(0o600);
  });

  test('codex gets each stdio server as a private wrapper script that keeps its env and args', () => {
    const codex = profile('codex');
    expect(codex.mcp!.http).toBe(false);
    const wrapper = join(dir, 'mcp-bridge.sh');
    expect(codex.mcp!.launch([stdio], dir, m => log.push(m))).toEqual({args: ['-c', `mcp_servers.bridge.command=${JSON.stringify(wrapper)}`], env: {}});
    expect(statSync(wrapper).mode & 0o777).toBe(0o700);
    expect(execFileSync(wrapper, {encoding: 'utf8', env: {PATH: process.env.PATH}})).toBe("t'k $x|it's");
  });

  test('opencode, gemini and copilot read a config file the launch points at', () => {
    let r = profile('opencode').mcp!.launch([stdio], dir, () => {});
    expect(r.env).toEqual({OPENCODE_CONFIG: join(dir, 'opencode.json')});
    expect(JSON.parse(readFileSync(r.env.OPENCODE_CONFIG!, 'utf8')).mcp).toEqual({bridge: {type: 'local', command: [join(dir, 'mcp-bridge.sh')], enabled: true}});
    r = profile('gemini').mcp!.launch([stdio], dir, () => {});
    expect(JSON.parse(readFileSync(r.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH!, 'utf8'))).toEqual({mcpServers: {bridge: {command: join(dir, 'mcp-bridge.sh')}}});
    r = profile('copilot').mcp!.launch([stdio], dir, () => {});
    expect(r.args).toEqual(['--additional-mcp-config', `@${join(dir, 'copilot-mcp.json')}`]);
    expect(JSON.parse(readFileSync(join(dir, 'copilot-mcp.json'), 'utf8')).mcpServers.bridge).toMatchObject({type: 'local', tools: ['*']});
  });

  test('stdio-only kinds skip http servers; names are made valid and unique', () => {
    const seen: string[] = [];
    const r = profile('codex').mcp!.launch([http, {...stdio, name: 'a.b'}, {...stdio, name: 'a/b'}], dir, m => seen.push(m));
    expect(r.args.filter((_, i) => i % 2).map(a => a.split('.command=')[0])).toEqual(['mcp_servers.a_b', 'mcp_servers.a_b_2']);
    expect(seen).toEqual(['skipping MCP server web: this kind takes stdio servers only']);
  });

  test('other kinds get generic keys and no launch args or MCP wiring', () => {
    const pi = profile('pi');
    expect(pi).toMatchObject({allowKeys: ['enter'], rejectKeys: ['esc'], cancelKeys: ['esc']});
    expect(pi.launchArgs).toBeUndefined();
    expect(pi.mcp).toBeUndefined();
  });
});

describe('json-rpc peer', () => {
  const pair = () => {
    const ab = new PassThrough(), ba = new PassThrough();
    return [new Peer(ba, ab), new Peer(ab, ba)] as const;
  };

  test('requests in both directions, errors, unknown methods', async () => {
    const [a, b] = pair();
    b.onRequest('add', ({x, y}) => x + y);
    b.onRequest('boom', () => { throw new RpcError(-32002, 'nope', {why: 1}); });
    a.onRequest('ping', () => 'pong');
    expect(await a.request('add', {x: 1, y: 2})).toBe(3);
    expect(await b.request('ping', {})).toBe('pong');
    expect(a.request('boom', {})).rejects.toMatchObject({code: -32002, message: 'nope', data: {why: 1}});
    expect(a.request('missing', {})).rejects.toMatchObject({code: -32601});
  });

  test('notifications and request withdrawal', async () => {
    const [a, b] = pair();
    const seen: unknown[] = [];
    b.onNotification('note', p => { seen.push(p); });
    b.onNotification('$/cancel_request', p => { seen.push(p); });
    a.notify('note', {n: 1});
    const slow = a.start('slow', {});
    slow.result.catch(() => {});
    slow.cancel();
    await new Promise(r => setTimeout(r, 20));
    expect(seen).toEqual([{n: 1}, {requestId: 0}]);
  });
});

describe('forwarded environment', () => {
  test('names match exactly and NAME* matches a prefix', () => {
    const source = {GH_TOKEN: 't', GH_TOKENS: 'no', GIT_CONFIG_COUNT: '1', PATH: '/bin', EMPTY: undefined};
    expect(forwardedEnv(source, DEFAULT_FORWARD_ENV)).toEqual({GH_TOKEN: 't', GIT_CONFIG_COUNT: '1'});
    expect(forwardedEnv(source, [])).toEqual({});
  });

  test('the list is comma-separated, may be empty, and refuses anything but names', () => {
    expect(parseForwardEnv(' A, B_* ,')).toEqual(['A', 'B_*']);
    expect(parseForwardEnv('')).toEqual([]);
    expect(() => parseForwardEnv('A=1')).toThrow('not a variable name');
    expect(() => parseForwardEnv('*')).toThrow('not a variable name');
    expect(forwardEnvList(undefined)).toEqual(DEFAULT_FORWARD_ENV);
    expect(forwardEnvList('+MY_FLAG')).toEqual([...DEFAULT_FORWARD_ENV, 'MY_FLAG']);
    expect(forwardEnvList('MY_FLAG')).toEqual(['MY_FLAG']);
  });
});

describe('finding hc', () => {
  test('HC_BIN_PATH, then PATH, then the installer default ~/.local/bin', () => {
    const home = mkdtempSync(join(tmpdir(), 'hacp-home-'));
    const onPath = mkdtempSync(join(tmpdir(), 'hacp-path-'));
    try {
      expect(defaultHcBin({HOME: home, PATH: '/nowhere'})).toBe('hc');
      mkdirSync(join(home, '.local', 'bin'), {recursive: true});
      writeFileSync(join(home, '.local', 'bin', 'hc'), '#!/bin/sh\n', {mode: 0o755});
      expect(defaultHcBin({HOME: home, PATH: '/nowhere'})).toBe(join(home, '.local', 'bin', 'hc'));
      writeFileSync(join(onPath, 'hc'), '#!/bin/sh\n', {mode: 0o755});
      expect(defaultHcBin({HOME: home, PATH: `/nowhere:${onPath}`})).toBe('hc');
      expect(defaultHcBin({HOME: home, PATH: onPath, HC_BIN_PATH: '/opt/hc'})).toBe('/opt/hc');
    } finally {
      rmSync(home, {recursive: true, force: true});
      rmSync(onPath, {recursive: true, force: true});
    }
  });
});
