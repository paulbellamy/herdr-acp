// What did the agent add to its terminal during a turn? Diff the transcript read before the
// prompt against the one read after: lines matched by the LCS are old history or unchanged
// chrome, inserted runs are the turn. Scrolled-off history shows up as deletions and is ignored.

export type Hunk = {start: number; lines: string[]; replaced: number};

const MAX_LINES = 1500;

export function insertions(before: string[], after: string[]): Hunk[] {
  const a = before.slice(-MAX_LINES), b = after.slice(-MAX_LINES);
  const n = a.length, m = b.length, w = m + 1;
  // lcs[i*w+j] = LCS length of a[i:], b[j:]
  const lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i * w + j] = a[i] === b[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
  const hunks: Hunk[] = [];
  let cur: Hunk | undefined;
  let i = 0, j = 0;
  const close = () => { if (cur && cur.lines.length) hunks.push(cur); cur = undefined; };
  while (j < m) {
    if (i < n && a[i] === b[j]) { close(); i++; j++; }
    else if (i < n && lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) { (cur ??= {start: j, lines: [], replaced: 0}).replaced++; i++; }
    else { (cur ??= {start: j, lines: [], replaced: 0}).lines.push(b[j]); j++; }
  }
  close();
  return hunks;
}

const DECORATION = /^[\s─-╿▀-▟⠀-⣿·•…─━│┃╭╮╰╯▔▁▏▕⎿⏵⏴]*$/;
const PROMPT_GLYPHS = /^[\s>›❯»│┃$%#]+/;

function clean(line: string): string {
  return line.replace(/^\s*[│┃]\s?/, '').replace(/\s?[│┃]\s*$/, '').trimEnd();
}

// tailRows: how many bottom rows count as the agent's input box / status bar. A short hunk
// that only rewrote those rows is chrome (token counters, hints), not output.
export function extractResponse(before: string, after: string, prompt: string, tailRows = 8): string {
  const b = before.split('\n').map(l => l.trimEnd());
  const a = after.split('\n').map(l => l.trimEnd());
  while (a.length && !a[a.length - 1]) a.pop();
  // the TUI echoes the typed prompt; drop each prompt line once, so an answer that quotes it survives
  const echo = prompt.split('\n').map(l => l.replace(PROMPT_GLYPHS, '').trim()).filter(Boolean);
  const all = insertions(b, a);
  const chrome = (h: Hunk) => h.start >= a.length - tailRows && h.replaced > 0 && h.lines.length <= 3;
  // when the turn produced nothing else, a rewritten bottom row is all there is to show
  const hunks = all.some(h => !chrome(h)) ? all.filter(h => !chrome(h)) : all;
  const out: string[] = [];
  for (const h of hunks) {
    for (const raw of h.lines) {
      if (DECORATION.test(raw)) { out.push(''); continue; }
      const line = clean(raw);
      const at = echo.indexOf(line.replace(PROMPT_GLYPHS, '').trim());
      if (at >= 0) { echo.splice(at, 1); continue; }
      out.push(line);
    }
    out.push('');
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
