// What differs between agent kinds, as far as driving them over ACP goes.

import {type McpWiring, WIRING} from './mcp.ts';

export type KindProfile = {
  allowKeys: string[]; // answer an approval dialog with "yes"
  rejectKeys: string[]; // ... with "no"
  cancelKeys: string[]; // interrupt a running turn
  tailRows: number; // bottom rows that are input box / status bar, not output
  transcript?: 'claude';
  mcp?: McpWiring; // how ACP's MCP servers reach the agent at launch, if they can
  launchArgs?: (o: {sessionUuid: string; userArgs: string[]}) => string[];
};

const base: KindProfile = {allowKeys: ['enter'], rejectKeys: ['esc'], cancelKeys: ['esc'], tailRows: 8};

const RESUME_FLAGS = new Set(['--resume', '-r', '--continue', '-c', '--session-id', '--fork-session']);

export const KINDS: Record<string, Partial<KindProfile>> = {
  claude: {
    transcript: 'claude',
    tailRows: 10,
    launchArgs: ({sessionUuid, userArgs}) =>
      // pinning the session id is how the transcript adapter finds the conversation file
      userArgs.some(a => RESUME_FLAGS.has(a.split('=')[0]!)) ? [] : ['--session-id', sessionUuid],
  },
};

export function profile(kind: string): KindProfile {
  return {...base, ...(WIRING[kind] ? {mcp: WIRING[kind]} : {}), ...KINDS[kind]};
}
