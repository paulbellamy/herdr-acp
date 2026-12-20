import type {SessionUpdate} from '@agentclientprotocol/sdk';
import type {Hc} from '../hc.ts';

export type SourceContext = {
  hc: Hc;
  target: () => string; // terminal name or address; read lazily because a session can move
  label: string;
  emit: (update: SessionUpdate) => void;
  log: (msg: string) => void;
};

// Turns what the agent does during one prompt turn into ACP session updates.
export interface OutputSource {
  begin(prompt: string): Promise<void>;
  poll(): Promise<void>; // called on a timer while the agent works
  finish(): Promise<void>; // the agent settled: flush whatever is left
  // The tool call the agent is most likely asking permission for, so the request can point at it.
  pendingToolCall(): Promise<{toolCallId: string; title: string} | undefined>;
}
