// ACP prompts are content blocks; hc agents are TUIs that take typed text.
// Flatten blocks into one submission: text passes through, file links become paths,
// and anything too big (or binary) to paste is written to a file the agent can open.

import {mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {ContentBlock} from '@agentclientprotocol/sdk';

export const INLINE_LIMIT = 8 * 1024;
// Linux caps a single argv string at 128KiB (MAX_ARG_STRLEN) and the prompt travels as one.
export const PROMPT_LIMIT = 64 * 1024;

const EXT: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp',
  'audio/wav': '.wav', 'audio/mpeg': '.mp3', 'text/markdown': '.md', 'application/json': '.json',
};

export function uriToPath(uri: string): string {
  if (uri.startsWith('file://')) {
    try { return fileURLToPath(uri); } catch { /* fall through */ }
  }
  return uri;
}

export class PromptRenderer {
  private dir: string;
  private n = 0;
  constructor(dir: string) { this.dir = dir; }

  private spill(data: string | Buffer, hint: string, mime?: string | null): string {
    mkdirSync(this.dir, {recursive: true});
    const base = hint.replace(/^.*[\\/]/, '').replace(/[^\w.-]+/g, '_').slice(0, 60) || 'attachment';
    const ext = /\.\w+$/.test(base) ? '' : (mime && EXT[mime]) || '.txt';
    const path = join(this.dir, `${++this.n}-${base}${ext}`);
    writeFileSync(path, data);
    return path;
  }

  render(blocks: ContentBlock[]): string {
    const parts: string[] = [];
    for (const b of blocks) {
      switch (b.type) {
        case 'text': parts.push(b.text); break;
        case 'resource_link': parts.push(uriToPath(b.uri)); break;
        case 'resource': {
          const r = b.resource;
          const where = uriToPath(r.uri);
          if ('text' in r) {
            if (r.text.length <= INLINE_LIMIT) parts.push(`\n<context uri="${r.uri}">\n${r.text}\n</context>\n`);
            else parts.push(`(contents of ${where} saved to ${this.spill(r.text, where, r.mimeType)})`);
          } else {
            parts.push(`(${where} saved to ${this.spill(Buffer.from(r.blob, 'base64'), where, r.mimeType)})`);
          }
          break;
        }
        case 'image':
        case 'audio':
          parts.push(`(${b.type} attached at ${this.spill(Buffer.from(b.data, 'base64'), b.type, b.mimeType)})`);
          break;
      }
    }
    let text = joinParts(parts).trim();
    if (text.length > PROMPT_LIMIT) {
      text = `The full request is too long to type; it is saved at ${this.spill(text, 'prompt.md')}. Read that file and do what it asks.`;
    }
    return text;
  }
}

// Adjacent inline items (text, then a path) read as one sentence; block-level context stays on its own lines.
function joinParts(parts: string[]): string {
  let out = '';
  for (const p of parts) {
    if (!out || out.endsWith('\n') || p.startsWith('\n') || /\s$/.test(out) || /^\s/.test(p)) out += p;
    else out += ' ' + p;
  }
  return out;
}
