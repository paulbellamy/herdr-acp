#!/usr/bin/env node
// herdr-acp: an ACP agent server (JSON-RPC on stdio) whose sessions are agents in hc.

import {parseArgs} from 'node:util';
import {type Config, HerdrAcpAgent, VERSION} from './agent.ts';
import {DEFAULT_FORWARD_ENV, forwardEnvList} from './env.ts';
import {defaultHcBin, Hc} from './hc.ts';
import {Peer} from './jsonrpc.ts';

const HELP = `herdr-acp ${VERSION} — drive hc-hosted agents from any ACP client

usage: herdr-acp [options] [-- <agent args>]

  --kind KIND            agent program to start in hc (claude, codex, opencode, gemini, ...) [claude]
  --cwd PATH             start agents here instead of the client's cwd
  --session NAME         hc session to use [$HC_SESSION]
  --machine LABEL        run the agent on a saved hc machine (disables local transcript reading)
  --hc-bin PATH          hc executable [$HC_BIN_PATH, else hc on PATH, else ~/.local/bin/hc]
  --name-prefix P        prefix for terminal names [acp]
  --start-timeout MS     agent startup timeout [60000]
  --turn-timeout MS      give up on a turn after this long [none]
  --poll MS              output polling interval while a turn runs [500]
  --history-lines N      scrollback rows to diff for screen-scraped answers [1000]
  --no-live-view         don't mirror the terminal into a tool call while the agent works
  --no-transcript        always screen-scrape, even for kinds with a transcript adapter
  --on-exit keep|close   what to do with started agents when the client goes away [keep]
  --unanswered MODE      a permission request the client answers "cancelled" without cancelling the
                         turn: cancel (end the turn) | reject (refuse that dialog) | hc (leave
                         it for someone to answer in hc) [cancel]
  --forward-env LIST     comma-separated NAMEs / NAME* prefixes of this process's environment that
                         started agents inherit; empty for none, a leading + adds to the default
                         [$HERDR_ACP_FORWARD_ENV, else ${DEFAULT_FORWARD_ENV.join(',')}]
  --allow-keys KEYS      keys that approve a dialog [enter]
  --reject-keys KEYS     keys that reject a dialog [esc]
  --cancel-keys KEYS     keys that interrupt a turn [esc]
  -v, --verbose          log to stderr
`;

function parse() {
  return parseArgs({
    allowPositionals: true,
    options: {
      kind: {type: 'string'}, cwd: {type: 'string'}, session: {type: 'string'}, machine: {type: 'string'},
      'hc-bin': {type: 'string'}, 'name-prefix': {type: 'string'}, 'start-timeout': {type: 'string'},
      'turn-timeout': {type: 'string'}, poll: {type: 'string'}, 'history-lines': {type: 'string'},
      'no-live-view': {type: 'boolean'}, 'no-transcript': {type: 'boolean'}, 'on-exit': {type: 'string'},
      'forward-env': {type: 'string'}, unanswered: {type: 'string'},
      'allow-keys': {type: 'string'}, 'reject-keys': {type: 'string'}, 'cancel-keys': {type: 'string'},
      verbose: {type: 'boolean', short: 'v'}, version: {type: 'boolean'}, help: {type: 'boolean', short: 'h'},
    },
  });
}

function run({values: v, positionals}: ReturnType<typeof parse>) {
  if (v.help) return void process.stdout.write(HELP);
  if (v.version) return void process.stdout.write(`herdr-acp ${VERSION}\n`);

  const fail = (msg: string): never => { process.stderr.write(`herdr-acp: ${msg}\n`); process.exit(2); };
  const oneOf = <T extends string>(name: string, val: string | undefined, allowed: readonly T[], dflt: T): T =>
    val === undefined ? dflt : (allowed as readonly string[]).includes(val) ? (val as T) : fail(`--${name} must be one of ${allowed.join(', ')}`);
  const int = (name: string, val: string | undefined) => {
    if (val === undefined) return undefined;
    const n = Number(val);
    return Number.isInteger(n) && n > 0 ? n : fail(`--${name} must be a positive integer`);
  };
  const forwardEnv = (val: string | undefined) => {
    try { return forwardEnvList(val); } catch (e) { return fail((e as Error).message); }
  };
  const keys = (val: string | undefined) => (val === undefined ? undefined : val.split(/\s+/).filter(Boolean));

  const verbose = v.verbose || process.env.HERDR_ACP_LOG === '1';
  const log = verbose ? (m: string) => process.stderr.write(`herdr-acp: ${m}\n`) : () => {};
  const session = v.session ?? process.env.HC_SESSION;
  const hc = new Hc({
    bin: v['hc-bin'] ?? defaultHcBin(),
    session,
    machine: v.machine,
    log,
  });
  const cfg: Config = {
    kind: v.kind ?? process.env.HERDR_ACP_KIND ?? 'claude',
    agentArgs: positionals,
    cwd: v.cwd,
    namePrefix: v['name-prefix'] ?? 'acp',
    startTimeoutMs: int('start-timeout', v['start-timeout']) ?? 60_000,
    turnTimeoutMs: int('turn-timeout', v['turn-timeout']),
    pollMs: int('poll', v.poll) ?? 500,
    historyLines: int('history-lines', v['history-lines']) ?? 1000,
    liveView: !v['no-live-view'],
    transcripts: !v['no-transcript'] && !v.machine,
    onExit: oneOf('on-exit', v['on-exit'], ['keep', 'close'] as const, 'keep'),
    unanswered: oneOf('unanswered', v.unanswered, ['cancel', 'reject', 'hc'] as const, 'cancel'),
    forwardEnv: forwardEnv(v['forward-env'] ?? process.env.HERDR_ACP_FORWARD_ENV),
    keys: Object.fromEntries(Object.entries({allowKeys: keys(v['allow-keys']), rejectKeys: keys(v['reject-keys']), cancelKeys: keys(v['cancel-keys'])}).filter(([, k]) => k)),
    log,
  };
  if (!/^[a-z][a-z0-9_-]{0,22}$/.test(cfg.namePrefix)) fail('--name-prefix must match [a-z][a-z0-9_-]{0,22}');

  const peer = new Peer(process.stdin, process.stdout);
  const agent = new HerdrAcpAgent(peer, hc, cfg);
  log(`ready: kind=${cfg.kind} session=${session ?? '(default)'}`);
  let exiting = false;
  const exit = async () => {
    if (exiting) return;
    exiting = true;
    await agent.shutdown();
    process.exit(0);
  };
  void peer.closed.then(exit);
  process.on('SIGTERM', exit);
  process.on('SIGINT', exit);
}

let args: ReturnType<typeof parse>;
try { args = parse(); } catch (e) {
  process.stderr.write(`herdr-acp: ${e instanceof Error ? e.message : e}\n\n${HELP}`);
  process.exit(2);
}
run(args);