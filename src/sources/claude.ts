// Claude Code writes its conversation to ~/.claude/projects/<cwd-slug>/<session-id>.jsonl, one
// content block per line. Tailing that file gives real structure (text, thinking, tool calls and
// their results) instead of screen scrapes. The screen source stays underneath as a fallback.

import {existsSync, openSync, readSync, closeSync, readdirSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import type {SessionUpdate, ToolKind, ToolCallContent, ToolCallLocation} from '@agentclientprotocol/sdk';
import type {ScreenSource} from './screen.ts';
import type {OutputSource, SourceContext} from './types.ts';

const RESULT_LIMIT = 8000;
const LOCATE_GRACE_MS = 3000;

export function claudeConfigDir(env = process.env) { return env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'); }

export function findTranscript(sessionId: string, configDir = claudeConfigDir()): string | undefined {
  const projects = join(configDir, 'projects');
  let dirs: string[];
  try { dirs = readdirSync(projects); } catch { return undefined; }
  for (const d of dirs) {
    const p = join(projects, d, `${sessionId}.jsonl`);
    if (existsSync(p)) return p;
  }
  return undefined;
}

// --- transcript entry -> ACP updates (pure, for tests) --------------------------------------------

export type TranscriptState = {tools: Map<string, {name: string; title: string; done: boolean}>; textSoFar: boolean};
export const newTranscriptState = (): TranscriptState => ({tools: new Map(), textSoFar: false});

export function entryToUpdates(entry: any, st: TranscriptState): SessionUpdate[] {
  if (!entry || entry.isSidechain || !entry.message) return [];
  const content = entry.message.content;
  if (!Array.isArray(content)) return []; // plain-string user entries are our own prompt echoed back
  const out: SessionUpdate[] = [];
  for (const b of content) {
    if (entry.type === 'assistant' && b.type === 'text' && b.text) {
      // blocks are separate paragraphs; clients that concatenate chunks would otherwise glue them
      out.push({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: (st.textSoFar ? '\n\n' : '') + b.text}});
      st.textSoFar = true;
    } else if (entry.type === 'assistant' && b.type === 'thinking' && b.thinking) {
      out.push({sessionUpdate: 'agent_thought_chunk', content: {type: 'text', text: b.thinking}});
    } else if (entry.type === 'assistant' && b.type === 'tool_use') {
      if (b.name === 'TodoWrite' && Array.isArray(b.input?.todos)) {
        st.tools.set(b.id, {name: b.name, title: 'Update plan', done: true});
        out.push({sessionUpdate: 'plan', entries: b.input.todos.map((t: any) => ({
          content: String(t.content ?? t.activeForm ?? ''), priority: 'medium',
          status: t.status === 'completed' || t.status === 'in_progress' ? t.status : 'pending',
        }))});
        continue;
      }
      const d = describeTool(b.name, b.input ?? {});
      st.tools.set(b.id, {name: b.name, title: d.title, done: false});
      out.push({sessionUpdate: 'tool_call', toolCallId: b.id, title: d.title, kind: d.kind, status: 'in_progress',
        rawInput: b.input, ...(d.content ? {content: d.content} : {}), ...(d.locations ? {locations: d.locations} : {})});
    } else if (entry.type === 'user' && b.type === 'tool_result') {
      const tool = st.tools.get(b.tool_use_id);
      if (tool?.name === 'TodoWrite') continue;
      if (tool) tool.done = true;
      const failed = !!b.is_error;
      const text = resultText(b.content);
      // edits already show their diff; only replace it when there is an error to explain
      const keep = !failed && (tool?.name === 'Edit' || tool?.name === 'MultiEdit' || tool?.name === 'Write');
      out.push({sessionUpdate: 'tool_call_update', toolCallId: b.tool_use_id, status: failed ? 'failed' : 'completed',
        ...(keep || !text ? {} : {content: [textContent(text)]})});
    }
  }
  return out;
}

function resultText(c: unknown): string {
  let s = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x: any) => (x?.type === 'text' ? x.text : x?.type ? `[${x.type}]` : '')).join('\n') : '';
  if (s.length > RESULT_LIMIT) s = s.slice(0, RESULT_LIMIT) + `\n… (${s.length - RESULT_LIMIT} more characters)`;
  return s;
}

const textContent = (text: string): ToolCallContent => ({type: 'content', content: {type: 'text', text}});

export function describeTool(name: string, input: any): {title: string; kind: ToolKind; content?: ToolCallContent[]; locations?: ToolCallLocation[]} {
  const path: string | undefined = input.file_path ?? input.notebook_path ?? input.path;
  const loc = path ? [{path, ...(typeof input.offset === 'number' ? {line: input.offset} : {})}] : undefined;
  switch (name) {
    case 'Read': return {title: `Read ${path ?? ''}`.trim(), kind: 'read', locations: loc};
    case 'Write': return {title: `Write ${path}`, kind: 'edit', locations: loc, content: path ? [{type: 'diff', path, oldText: null, newText: String(input.content ?? '')}] : undefined};
    case 'Edit': return {title: `Edit ${path}`, kind: 'edit', locations: loc, content: path ? [{type: 'diff', path, oldText: String(input.old_string ?? ''), newText: String(input.new_string ?? '')}] : undefined};
    case 'MultiEdit': return {title: `Edit ${path}`, kind: 'edit', locations: loc, content: path && Array.isArray(input.edits)
      ? input.edits.map((e: any) => ({type: 'diff' as const, path, oldText: String(e.old_string ?? ''), newText: String(e.new_string ?? '')})) : undefined};
    case 'NotebookEdit': return {title: `Edit ${path}`, kind: 'edit', locations: loc};
    case 'Bash': return {title: input.description || `\`${String(input.command ?? '').slice(0, 120)}\``, kind: 'execute',
      content: input.command ? [textContent('```sh\n' + input.command + '\n```')] : undefined};
    case 'Grep': return {title: `grep ${JSON.stringify(input.pattern ?? '')}${path ? ` ${path}` : ''}`, kind: 'search', locations: loc};
    case 'Glob': return {title: `glob ${input.pattern ?? ''}`, kind: 'search', locations: loc};
    case 'LS': return {title: `ls ${path ?? ''}`.trim(), kind: 'search', locations: loc};
    case 'WebFetch': return {title: `Fetch ${input.url ?? ''}`.trim(), kind: 'fetch'};
    case 'WebSearch': return {title: `Search ${JSON.stringify(input.query ?? '')}`, kind: 'fetch'};
    case 'Task': case 'Agent': return {title: input.description || 'Subagent', kind: 'think'};
    case 'ExitPlanMode': return {title: 'Exit plan mode', kind: 'switch_mode', content: input.plan ? [textContent(String(input.plan))] : undefined};
    default: return {title: name.startsWith('mcp__') ? name.split('__').slice(1).join(': ') : name, kind: 'other'};
  }
}

// --- the source ----------------------------------------------------------------------------------

export class ClaudeTranscriptSource implements OutputSource {
  private ctx: SourceContext;
  private fallback: ScreenSource;
  private locate: () => Promise<string | undefined>;
  private path: string | undefined;
  private offset = 0;
  private partial = '';
  private st = newTranscriptState();
  private produced = false;
  private beganAt = 0;

  constructor(ctx: SourceContext, fallback: ScreenSource, locate: () => Promise<string | undefined>) {
    this.ctx = ctx;
    this.fallback = fallback;
    this.locate = locate;
  }

  async begin(prompt: string) {
    this.produced = false;
    this.beganAt = Date.now();
    this.st.textSoFar = false;
    // re-resolve every turn: /clear starts a new session file
    this.path = (await this.locate()) ?? this.path;
    await this.fallback.begin(prompt, {passive: !!this.path});
    // claude creates the file on the first message, so a missing file means "start from zero"
    this.offset = this.path && existsSync(this.path) ? statSync(this.path).size : 0;
    this.partial = '';
    this.ctx.log(`claude transcript: ${this.path ?? '(not found yet)'} @${this.offset}`);
  }

  async poll() {
    if (!this.path) {
      this.path = await this.locate();
      if (this.path) this.ctx.log(`claude transcript found: ${this.path}`);
    }
    if (this.path) this.drain();
    // claude only creates the file on its first write; mirror the screen if it never shows up
    else if (Date.now() - this.beganAt > LOCATE_GRACE_MS) await this.fallback.poll();
  }

  async finish() {
    // claude can append the last block just after hc sees the turn end; wait for the file to settle
    let quiet = 0;
    for (let i = 0; i < 20 && quiet < 2; i++) {
      await sleep(150);
      quiet = this.drain() ? 0 : quiet + 1;
    }
    if (this.produced) await this.fallback.finishLiveOnly();
    else await this.fallback.finish();
  }

  // hc can report the dialog before our next poll has read the tool_use that caused it
  async pendingToolCall() {
    this.drain();
    let last: {toolCallId: string; title: string} | undefined;
    for (const [id, t] of this.st.tools) if (!t.done) last = {toolCallId: id, title: t.title};
    return last;
  }

  // Returns whether any new updates came out.
  private drain(): boolean {
    if (!this.path || !existsSync(this.path)) return false;
    const size = statSync(this.path).size;
    if (size < this.offset) this.offset = 0; // rewritten
    if (size === this.offset) return false;
    const fd = openSync(this.path, 'r');
    const buf = Buffer.alloc(size - this.offset);
    try { readSync(fd, buf, 0, buf.length, this.offset); } finally { closeSync(fd); }
    this.offset = size;
    const lines = (this.partial + buf.toString('utf8')).split('\n');
    this.partial = lines.pop() ?? '';
    let any = false;
    for (const line of lines) {
      if (!line.trim()) continue;
      let entry: unknown;
      try { entry = JSON.parse(line); } catch { continue; }
      for (const u of entryToUpdates(entry, this.st)) {
        this.ctx.emit(u);
        this.produced = true;
        any = true;
      }
    }
    return any;
  }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
