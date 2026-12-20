// Works for any hc terminal: mirror the visible screen into a tool call while the agent
// works, then diff the scrollback from before and after the turn to get the reply text.

import {extractResponse} from '../diff.ts';
import type {OutputSource, SourceContext} from './types.ts';

export type ScreenOptions = {liveView: boolean; historyLines: number; tailRows: number};

let liveSeq = 0;

export class ScreenSource implements OutputSource {
  private ctx: SourceContext;
  private opts: ScreenOptions;
  private prompt = '';
  private before = '';
  private liveId: string | undefined;
  private lastScreen = '';

  constructor(ctx: SourceContext, opts: ScreenOptions) {
    this.ctx = ctx;
    this.opts = opts;
  }

  // Passive mode snapshots only the visible screen; reading history from a full-screen TUI can
  // scroll it, which is not worth doing for a fallback that may never be used.
  private passive = false;

  async begin(prompt: string, o: {passive?: boolean} = {}) {
    this.prompt = prompt;
    this.liveId = undefined;
    this.lastScreen = '';
    this.passive = !!o.passive;
    this.before = this.passive ? (await this.screen()) ?? '' : await this.history();
  }

  async poll() {
    if (!this.opts.liveView) return;
    const screen = await this.screen();
    if (screen === undefined || screen === this.lastScreen) return;
    this.lastScreen = screen;
    if (!this.liveId) {
      this.liveId = `hc-live-${++liveSeq}`;
      this.ctx.emit({sessionUpdate: 'tool_call', toolCallId: this.liveId, title: this.ctx.label, kind: 'other', status: 'in_progress', content: [fence(screen)]});
    } else {
      this.ctx.emit({sessionUpdate: 'tool_call_update', toolCallId: this.liveId, content: [fence(screen)]});
    }
  }

  async finishLiveOnly() {
    if (this.liveId) this.ctx.emit({sessionUpdate: 'tool_call_update', toolCallId: this.liveId, status: 'completed'});
    this.liveId = undefined;
  }

  async finish() {
    await this.finishLiveOnly();
    const after = this.passive ? (await this.screen()) ?? '' : await this.history();
    const text = extractResponse(this.before, after, this.prompt, this.opts.tailRows);
    if (text) {
      this.ctx.emit({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text}});
    }
  }

  async pendingToolCall() { return undefined; }

  async screen(): Promise<string | undefined> {
    try {
      const r = await this.ctx.hc.read(this.ctx.target(), {lines: 0});
      return trimBlank(r.text);
    } catch (e) {
      this.ctx.log(`screen read failed: ${e}`);
      return undefined;
    }
  }

  private async history(): Promise<string> {
    try {
      const r = await this.ctx.hc.read(this.ctx.target(), {lines: this.opts.historyLines});
      return trimBlank(r.text);
    } catch (e) {
      this.ctx.log(`history read failed, using visible screen: ${e}`);
      return (await this.screen()) ?? '';
    }
  }
}

function trimBlank(s: string) { return s.replace(/\s+$/, ''); }

function fence(text: string) {
  const ticks = text.includes('```') ? '````' : '```';
  return {type: 'content' as const, content: {type: 'text' as const, text: `${ticks}\n${text}\n${ticks}`}};
}
