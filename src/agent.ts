// The ACP agent side. Each ACP session is one hc terminal running a coding agent:
// session/new starts it, session/prompt pastes into it and waits for its turn,
// OSC 7501 status drives the lifecycle (blocked becomes session/request_permission),
// and session/cancel sends the kind's interrupt keys.

import {spawn} from 'node:child_process';
import {randomBytes, randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {isAbsolute, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {
  ContentBlock, InitializeRequest, InitializeResponse, ListSessionsRequest, ListSessionsResponse, NewSessionRequest,
  NewSessionResponse, PromptRequest, PromptResponse, RequestPermissionResponse, ResumeSessionRequest, SessionInfo,
  SessionUpdate, StopReason,
} from '@agentclientprotocol/sdk';
import {forwardedEnv} from './env.ts';
import {type AgentInfo, Hc, HcError, type Terminal, toAgentInfo} from './hc.ts';
import {ErrorCodes, type Peer, RpcError} from './jsonrpc.ts';
import {type KindProfile, profile} from './kinds.ts';
import type {McpLaunch} from './mcp.ts';
import {PromptRenderer} from './prompt.ts';
import {ClaudeTranscriptSource, findTranscript} from './sources/claude.ts';
import {ScreenSource} from './sources/screen.ts';
import type {OutputSource, SourceContext} from './sources/types.ts';

// Read the installed package version at runtime so the CLI and ACP agentInfo
// never drift from package.json (works from src/ and from the built dist/).
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {version: string};
export const VERSION = pkg.version;

export type Config = {
  kind: string;
  agentArgs: string[];
  cwd?: string; // force the agent's cwd instead of the client's (e.g. paths on a --machine host)
  namePrefix: string;
  startTimeoutMs: number;
  turnTimeoutMs?: number;
  pollMs: number;
  liveView: boolean;
  historyLines: number;
  transcripts: boolean; // false when the agent runs on another machine
  onExit: 'keep' | 'close';
  forwardEnv: string[]; // names / NAME* prefixes of this process's environment the agent inherits
  // a permission request the client answers `cancelled` outside a session/cancel: end the turn,
  // reject just that dialog, or leave the dialog for someone to answer in hc
  unanswered: 'cancel' | 'reject' | 'hc';
  keys: Partial<Pick<KindProfile, 'allowKeys' | 'rejectKeys' | 'cancelKeys'>>;
  log: (msg: string) => void;
};

type Owned = {id: string}; // terminal name; hc owns the terminal itself
type Turn = {abort: AbortController; cancelled: boolean};

type SessionOpts = {
  id: string;
  target: string;
  kind: string;
  cwd: string;
  owned?: Owned;
  tmp: string;
  transcript?: () => Promise<string | undefined>;
};

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const isAbort = (e: unknown) => (e as any)?.name === 'AbortError';
const LABELS = {managed: 'herdr-acp', kind: 'herdr-acp.kind', session: 'herdr-acp.session'};

class Session {
  id: string;
  target: string;
  kind: string;
  cwd: string;
  owned?: Owned;
  prof: KindProfile;
  screen: ScreenSource;
  source: OutputSource;
  renderer: PromptRenderer;
  tmp: string;
  turn?: Turn;
  private permissionSeq = 0;
  private agent: HerdrAcpAgent;

  constructor(agent: HerdrAcpAgent, o: SessionOpts) {
    this.agent = agent;
    this.id = o.id;
    this.target = o.target;
    this.kind = o.kind;
    this.cwd = o.cwd;
    this.owned = o.owned;
    this.tmp = o.tmp;
    this.prof = {...profile(o.kind), ...agent.cfg.keys};
    this.renderer = new PromptRenderer(join(o.tmp, 'attachments'));
    const ctx: SourceContext = {
      hc: agent.hc,
      target: () => this.target,
      label: `${o.kind} · hc ${o.target}`,
      emit: u => agent.update(this.id, u),
      log: m => agent.cfg.log(`[${this.id}] ${m}`),
    };
    this.screen = new ScreenSource(ctx, {liveView: agent.cfg.liveView, historyLines: agent.cfg.historyLines, tailRows: this.prof.tailRows});
    this.source = o.transcript && agent.cfg.transcripts && this.prof.transcript === 'claude'
      ? new ClaudeTranscriptSource(ctx, this.screen, o.transcript)
      : this.screen;
  }

  private get hc() { return this.agent.hc; }
  private get cfg() { return this.agent.cfg; }

  async prompt(blocks: ContentBlock[]): Promise<StopReason> {
    if (this.turn) throw new RpcError(ErrorCodes.invalidRequest, 'a prompt is already running in this session');
    const text = this.renderer.render(blocks);
    if (!text) return 'end_turn';
    const turn: Turn = {abort: new AbortController(), cancelled: false};
    this.turn = turn;
    try {
      await this.source.begin(text);
      let polling = true;
      const poller = (async () => {
        while (polling) {
          await sleep(this.cfg.pollMs);
          if (!polling) break;
          try { await this.source.poll(); } catch (e) { this.cfg.log(`poll failed: ${e}`); }
        }
      })();
      try {
        let info = await this.submit(text, turn);
        while (!turn.cancelled && info.agent_status === 'blocked') {
          await this.askPermission(info, turn);
          if (turn.cancelled) break;
          info = await this.waitPastBlocked(info, turn);
        }
        if (turn.cancelled) await this.settleAfterCancel();
      } finally {
        polling = false;
        await poller;
      }
      await this.source.finish();
      return turn.cancelled ? 'cancelled' : 'end_turn';
    } finally {
      this.turn = undefined;
    }
  }

  // Type the prompt and wait for the agent to settle (idle, done or blocked).
  private async submit(text: string, turn: Turn): Promise<AgentInfo> {
    // a dialog may already be up before we type anything
    let current = await this.info();
    if (current.agent_status === 'blocked') {
      await this.askPermission(current, turn);
      if (turn.cancelled) return current;
      current = await this.waitPastBlocked(current, turn);
    }

    // `send --wait` waits for the turn this exact send starts, which is what makes status
    // reliable; a short timeout keeps cancellation responsive. Programs that never report
    // OSC 7501 return started: null, and fall back to screen-change detection.
    let sent;
    try {
      sent = await this.hc.send(this.target, text, {
        wait: true,
        timeoutMs: Math.min(this.cfg.turnTimeoutMs ?? 1000, 1000),
      }, turn.abort.signal);
    } catch (e) {
      if (isAbort(e)) return this.info();
      if (e instanceof HcError && e.code === 'blocked') {
        // a dialog raced the send: resolve it, then send the prompt again
        const info = await this.info();
        await this.askPermission(info, turn);
        if (turn.cancelled) return info;
        await this.waitPastBlocked(info, turn);
        sent = await this.hc.send(this.target, text, {
          wait: true,
          timeoutMs: Math.min(this.cfg.turnTimeoutMs ?? 1000, 1000),
        }, turn.abort.signal);
      } else if (e instanceof HcError && e.code === 'not_found') {
        throw new RpcError(ErrorCodes.resourceNotFound, `the hc terminal ${this.target} is gone (${e.message})`);
      } else {
        throw e instanceof HcError ? new RpcError(ErrorCodes.internalError, e.message) : e;
      }
    }

    if (sent.wait?.status === 'blocked' || sent.status === 'blocked') return this.info();
    if (sent.started === null) return this.waitByScreen(turn);
    return this.waitTurn(turn);
  }

  // Status-driven wait. hc's `send --wait` has already proved the turn started; now follow
  // status until it leaves `working`, or the agent asks for permission.
  private async waitTurn(turn: Turn): Promise<AgentInfo> {
    const startedAt = Date.now();
    for (;;) {
      if (turn.cancelled) return this.info();
      if (this.cfg.turnTimeoutMs && Date.now() - startedAt > this.cfg.turnTimeoutMs) {
        throw new RpcError(ErrorCodes.internalError, `turn timed out after ${this.cfg.turnTimeoutMs}ms; the agent is still running in hc ${this.target}`);
      }
      const info = await this.info();
      if (info.agent_status === 'blocked') return info;
      if (info.agent_status !== 'working') return info;
      const w = await this.hc.wait(this.target, {timeoutMs: 1000}, turn.abort.signal).catch(e => {
        if (isAbort(e)) return undefined;
        throw e;
      });
      if (turn.cancelled) return this.info();
      if (w && w.reason !== 'timeout') this.cfg.log(`wait ended: ${w.reason} (${w.status ?? 'no status'})`);
    }
  }

  // Agents without OSC 7501: wait for the screen to change, then for it to go quiet.
  private async waitByScreen(turn: Turn): Promise<AgentInfo> {
    const startedAt = Date.now();
    let lastScreen = '';
    let changedAt = Date.now();
    let sawOutput = false;
    for (;;) {
      if (turn.cancelled) return this.info();
      if (this.cfg.turnTimeoutMs && Date.now() - startedAt > this.cfg.turnTimeoutMs) {
        throw new RpcError(ErrorCodes.internalError, `turn timed out after ${this.cfg.turnTimeoutMs}ms; the agent is still running in hc ${this.target}`);
      }
      const info = await this.info();
      if (info.agent_status === 'blocked') return info;
      const screen = (await this.screen.screen()) ?? '';
      if (screen !== lastScreen) {
        lastScreen = screen;
        changedAt = Date.now();
        sawOutput = true;
      } else if (sawOutput && Date.now() - changedAt >= 1500) {
        return info;
      }
      await sleep(250);
    }
  }

  // After answering a dialog hc briefly still reports blocked; only trust a new turn or state.
  private async waitPastBlocked(before: AgentInfo, turn: Turn): Promise<AgentInfo> {
    const seq = before.turn;
    for (let i = 0; i < 40 && !turn.cancelled; i++) {
      const now = await this.info();
      if (now.turn > seq || now.agent_status !== 'blocked') break;
      await sleep(125);
    }
    if (turn.cancelled) return before;
    return this.waitTurn(turn);
  }

  // OSC 7501 said `blocked` (an approval/question dialog). Show the client what the terminal
  // shows and translate its answer into keys. The human can also answer in hc; then the
  // request is withdrawn.
  private async askPermission(info: AgentInfo, turn: Turn) {
    const screen = (await this.screen.screen()) ?? '';
    const pending = await this.source.pendingToolCall();
    const toolCallId = pending?.toolCallId ?? `hc-permission-${++this.permissionSeq}`;
    const req = this.agent.peer.start<RequestPermissionResponse>('session/request_permission', {
      sessionId: this.id,
      toolCall: {
        toolCallId,
        title: pending?.title ?? `${this.kind} is asking for input`,
        status: 'pending',
        content: [{type: 'content', content: {type: 'text', text: '```\n' + screen + '\n```'}}],
      },
      options: [
        {optionId: 'allow', name: `Allow (${this.prof.allowKeys.join(' ')})`, kind: 'allow_once'},
        {optionId: 'reject', name: `Reject (${this.prof.rejectKeys.join(' ')})`, kind: 'reject_once'},
      ],
    });
    let watching = true;
    const answeredElsewhere = this.answeredInHc(info.turn, () => watching);
    const winner = await Promise.race([req.result.then(r => ({r}), e => ({e})), answeredElsewhere.then(x => ({elsewhere: x}))]);
    watching = false;
    // session/cancel already sent the interrupt keys; more keys now could land on an idle prompt
    if (turn.cancelled) return;
    if ('elsewhere' in winner) {
      this.cfg.log('dialog was answered in hc; withdrawing the permission request');
      req.cancel();
      return;
    }
    if ('e' in winner) {
      this.cfg.log(`permission request failed: ${winner.e}; rejecting`);
      await this.hc.keys(this.target, this.prof.rejectKeys);
      return;
    }
    const outcome = winner.r.outcome;
    if (outcome.outcome === 'cancelled') {
      // not a session/cancel (that returned above): the client could not or would not decide
      if (this.cfg.unanswered === 'hc') {
        this.cfg.log('the client left the dialog unanswered; waiting for an answer in hc');
        await this.answeredInHc(info.turn, () => !turn.cancelled);
        return;
      }
      if (this.cfg.unanswered === 'cancel') turn.cancelled = true;
      await this.hc.keys(this.target, this.prof.rejectKeys);
      return;
    }
    const allow = outcome.optionId === 'allow';
    this.cfg.log(`permission ${allow ? 'granted' : 'rejected'}`);
    await this.hc.keys(this.target, allow ? this.prof.allowKeys : this.prof.rejectKeys);
  }

  private async answeredInHc(turn: number, watching: () => boolean): Promise<boolean> {
    while (watching()) {
      await sleep(500);
      if (!watching()) return false;
      try {
        const now = await this.info();
        if (now.turn > turn && now.agent_status !== 'blocked') return true;
      } catch { /* keep waiting */ }
    }
    return false;
  }

  cancel() {
    const turn = this.turn;
    if (!turn || turn.cancelled) return;
    turn.cancelled = true;
    turn.abort.abort();
    this.hc.keys(this.target, this.prof.cancelKeys).catch(e => this.cfg.log(`cancel keys failed: ${e}`));
  }

  // Wait for the interrupted agent to come to rest. If it is sitting at a dialog, dismiss it once,
  // but only after hc has had time to notice the interrupt: a blocked read can be stale.
  private async settleAfterCancel() {
    try {
      let info = await this.info();
      if (info.agent_status !== 'blocked') {
        await this.hc.wait(this.target, {timeoutMs: 10_000});
        return;
      }
      await sleep(1000);
      info = await this.info();
      if (info.agent_status !== 'blocked') return;
      await this.hc.keys(this.target, this.prof.rejectKeys);
      await this.waitPastBlocked(info, {abort: new AbortController(), cancelled: false});
    } catch (e) {
      this.cfg.log(`agent did not settle after cancel: ${e}`);
    }
  }

  private async info(): Promise<AgentInfo> {
    return toAgentInfo(await this.hc.get(this.target), this.kind);
  }

  async close(kill: boolean) {
    this.cancel();
    if (kill && this.owned) {
      try {
        await this.hc.kill(this.owned.id);
      } catch (e) {
        this.cfg.log(`killing ${this.owned.id} failed: ${e}`);
      }
      try {
        await this.hc.rm(this.owned.id);
      } catch (e) {
        this.cfg.log(`removing ${this.owned.id} failed: ${e}`);
      }
    }
    // a kept agent may still read its MCP config or attachments
    if (kill) rmSync(this.tmp, {recursive: true, force: true});
  }
}

export class HerdrAcpAgent {
  peer: Peer;
  hc: Hc;
  cfg: Config;
  private sessions = new Map<string, Session>();
  private tmpRoot?: string;
  private owned = new Map<string, Owned>(); // what --on-exit close must close, by session
  private watchdog = false;

  // Per-session files (MCP configs and wrapper scripts, attachments) live in one private directory,
  // created on first use. A fresh mkdtemp name means nobody else can have planted it.
  private root(): string {
    if (!this.tmpRoot) {
      const runtime = process.env.XDG_RUNTIME_DIR;
      this.tmpRoot = mkdtempSync(join(runtime && existsSync(runtime) ? runtime : tmpdir(), 'herdr-acp-'));
    }
    return this.tmpRoot;
  }

  constructor(peer: Peer, hc: Hc, cfg: Config) {
    this.peer = peer;
    this.hc = hc;
    this.cfg = cfg;
    peer.onRequest('initialize', p => this.initialize(p));
    peer.onRequest('authenticate', () => ({}));
    peer.onRequest('session/new', p => this.newSession(p));
    peer.onRequest('session/list', p => this.listSessions(p));
    peer.onRequest('session/resume', p => this.resumeSession(p));
    peer.onRequest('session/close', p => this.closeSession(p.sessionId));
    peer.onRequest('session/prompt', p => this.prompt(p));
    peer.onNotification('session/cancel', p => this.sessions.get(p.sessionId)?.cancel());
  }

  update(sessionId: string, update: SessionUpdate) { this.peer.notify('session/update', {sessionId, update}); }

  // Nothing works without an hc core, so say so here, where a client that checks its agent at
  // setup shows the error, rather than at the first session/new.
  async initialize(_p: InitializeRequest): Promise<InitializeResponse> {
    try {
      await this.hc.listTerminals(AbortSignal.timeout(15_000));
    } catch (e) {
      const why = e instanceof HcError ? e.message : (e as Error)?.name === 'TimeoutError' ? 'no answer within 15s' : String(e);
      throw new RpcError(ErrorCodes.internalError, `hc is not reachable from herdr-acp (${why})`);
    }
    const http = profile(this.cfg.kind).mcp?.http ?? false;
    return {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: {image: true, audio: false, embeddedContext: true},
        mcpCapabilities: {http, sse: http},
        sessionCapabilities: {list: {}, resume: {}, close: {}},
      },
      authMethods: [],
      agentInfo: {name: 'herdr-acp', title: `${this.cfg.kind} via hc`, version: VERSION},
    };
  }

  private session(id: string): Session {
    const s = this.sessions.get(id);
    if (!s) throw new RpcError(ErrorCodes.resourceNotFound, `unknown session ${id}`);
    return s;
  }

  async newSession(p: NewSessionRequest): Promise<NewSessionResponse> {
    const meta = ((p as any)._meta?.herdr ?? {}) as {kind?: string; args?: string[]};
    const kind = meta.kind ?? this.cfg.kind;
    const userArgs = meta.args ?? this.cfg.agentArgs;
    const cwd = this.cfg.cwd ?? p.cwd;
    if (!isAbsolute(cwd)) throw new RpcError(ErrorCodes.invalidParams, `cwd must be absolute: ${cwd}`);
    const name = `${this.cfg.namePrefix}-${randomBytes(4).toString('hex')}`;
    const tmp = join(this.root(), name);
    mkdirSync(tmp, {recursive: true, mode: 0o700});
    const prof = profile(kind);

    const sessionUuid = randomUUID();
    let mcp: McpLaunch = {args: [], env: {}};
    if (p.mcpServers?.length) {
      if (prof.mcp) mcp = prof.mcp.launch(p.mcpServers, tmp, m => this.cfg.log(`${kind}: ${m}`));
      else this.cfg.log(`${kind} has no launch-time MCP wiring here; ignoring ${p.mcpServers.length} MCP server(s)`);
    }
    const args = [...(prof.launchArgs?.({sessionUuid, userArgs}) ?? []), ...mcp.args, ...userArgs];
    const env = {...forwardedEnv(process.env, this.cfg.forwardEnv), ...mcp.env};

    let terminal: Terminal;
    try {
      terminal = await this.hc.runTerminal({
        name,
        cwd,
        argv: [kind, ...args],
        env,
        labels: {[LABELS.managed]: '1', [LABELS.kind]: kind, [LABELS.session]: sessionUuid},
      });
    } catch (e) {
      rmSync(tmp, {recursive: true, force: true});
      throw e instanceof HcError ? new RpcError(ErrorCodes.internalError, `could not start ${kind} in hc: ${e.message}`) : e;
    }

    const owned = {id: name};
    this.own(name, owned);
    try {
      await this.waitStarted(name, kind);
    } catch (e) {
      await new Session(this, {id: name, target: name, kind, cwd, owned, tmp}).close(true);
      this.own(name, undefined);
      throw e;
    }
    this.cfg.log(`started ${kind} as ${name} in ${terminal.address}`);
    const transcript = kind === 'claude' ? this.claudeLocator(sessionUuid) : undefined;
    this.sessions.set(name, new Session(this, {id: name, target: name, kind, cwd, owned, tmp, transcript}));
    return {sessionId: name};
  }

  // hc returns from `run --bg` as soon as the program is spawned. Wait until it is actually ready
  // to receive a prompt: a status-reporting agent reaches idle/done; a plain program's screen
  // settles. A startup dialog (trust folder, login...) has to be answered in hc.
  private async waitStarted(name: string, kind: string): Promise<AgentInfo> {
    const deadline = Date.now() + this.cfg.startTimeoutMs;
    let last = '';
    let stableSince = 0;
    for (;;) {
      const info = toAgentInfo(await this.hc.get(name), kind);
      if (info.agent_status === 'blocked') {
        throw new RpcError(ErrorCodes.internalError, `${kind} started in hc ${name} but is waiting at a startup prompt; answer it there (hc attach ${name}), then resume session ${name}`);
      }
      if (info.agent_status === 'idle' || info.agent_status === 'done') return info;
      if (Date.now() > deadline) return info; // let the first prompt try; it will report if the agent never came up
      const screen = (await this.hc.read(name, {lines: 0}).catch(() => undefined))?.text ?? '';
      if (screen && screen === last) {
        if (!stableSince) stableSince = Date.now();
        if (Date.now() - stableSince >= 1000) return info;
      } else {
        last = screen;
        stableSince = 0;
      }
      await sleep(250);
    }
  }

  private claudeLocator(sessionUuid: string) {
    return async () => findTranscript(sessionUuid);
  }

  async listSessions(p: ListSessionsRequest): Promise<ListSessionsResponse> {
    const terminals = await this.hc.listTerminals();
    const sessions: SessionInfo[] = [];
    for (const t of terminals) {
      const kind = t.labels?.[LABELS.kind] ?? t.argv?.[0] ?? 'agent';
      const managed = t.labels?.[LABELS.managed] === '1';
      if (!managed && !t.status) continue; // only agents, not every shell in the core
      const cwd = t.foreground?.cwd ?? t.cwd ?? '';
      if (p.cwd && p.cwd !== cwd && p.cwd !== t.cwd) continue;
      sessions.push({
        sessionId: t.name ?? t.address,
        cwd,
        title: `${kind} · ${t.name ?? t.address} (${toAgentInfo(t, kind).agent_status})`,
        _meta: {hc: {terminal: t.address, kind, status: toAgentInfo(t, kind).agent_status}},
      } as SessionInfo);
    }
    return {sessions};
  }

  // Attach to an agent already running in hc: one this shim started earlier (and kept on exit),
  // or any agent a human launched, addressed by terminal name or address.
  async resumeSession(p: ResumeSessionRequest) {
    if (this.sessions.has(p.sessionId)) return {};
    let t: Terminal;
    try {
      t = await this.hc.get(p.sessionId);
    } catch (e) {
      throw new RpcError(ErrorCodes.resourceNotFound, `no hc terminal ${p.sessionId}: ${e instanceof Error ? e.message : e}`);
    }
    const kind = t.labels?.[LABELS.kind] ?? this.cfg.kind;
    const tmp = join(this.root(), p.sessionId.replace(/[^\w-]+/g, '_'));
    mkdirSync(tmp, {recursive: true});
    const sessionUuid = t.labels?.[LABELS.session];
    const transcript = kind === 'claude' && sessionUuid ? this.claudeLocator(sessionUuid) : undefined;
    this.sessions.set(p.sessionId, new Session(this, {
      id: p.sessionId,
      target: t.address,
      kind,
      cwd: t.foreground?.cwd ?? t.cwd ?? p.cwd,
      tmp,
      transcript,
    }));
    return {};
  }

  async closeSession(id: string) {
    const s = this.session(id);
    this.sessions.delete(id);
    await s.close(true);
    this.own(id, undefined);
    return {};
  }

  // Under --on-exit close, record what each session created where a detached watchdog can find
  // it: if the shim is killed before shutdown() runs, the watchdog closes it instead.
  private own(id: string, owned: Owned | undefined) {
    if (this.cfg.onExit !== 'close') return;
    if (owned) this.owned.set(id, owned);
    else this.owned.delete(id);
    const path = join(this.root(), 'owned.json');
    writeFileSync(`${path}.tmp`, JSON.stringify([...this.owned.values()]), {mode: 0o600});
    renameSync(`${path}.tmp`, path);
    if (this.watchdog) return;
    this.watchdog = true;
    const job = {parent: process.pid, root: this.root(), bin: this.hc.bin, session: this.hc.session};
    // Source runs as .ts; the published bundle runs as .js. The watchdog must be its sibling.
    const watchdog = import.meta.url.endsWith('.ts') ? './watchdog.ts' : './watchdog.js';
    spawn(process.execPath, [fileURLToPath(new URL(watchdog, import.meta.url)), JSON.stringify(job)], {
      detached: true, stdio: 'ignore',
    }).unref();
  }

  async prompt(p: PromptRequest): Promise<PromptResponse> {
    return {stopReason: await this.session(p.sessionId).prompt(p.prompt)};
  }

  async shutdown() {
    await Promise.all([...this.sessions.values()].map(s => s.close(this.cfg.onExit === 'close')));
    this.sessions.clear();
    if (!this.tmpRoot) return;
    if (this.cfg.onExit === 'close') rmSync(this.tmpRoot, {recursive: true, force: true});
    else try { rmdirSync(this.tmpRoot); } catch { /* still holds files a kept agent may need */ }
  }
}