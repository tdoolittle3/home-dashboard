/** Mirrors HermesEvent in server/src/hermes.ts. */
export type HermesEvent =
  | { type: 'session'; id: string }
  | { type: 'delta'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool'; name: string; state: 'started' | 'completed' | 'failed'; preview?: string }
  | { type: 'denied'; text: string }
  | { type: 'error'; message: string }
  | { type: 'done' };

/** One tool call Hermes made on the way to an answer. */
export interface ToolStep {
  name: string;
  state: 'started' | 'completed' | 'failed';
  preview?: string;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  /** Reasoning streamed apart from the answer, when the backend splits it out. */
  thinking?: string;
  tools?: ToolStep[];
  /** Something the reader should know about the turn: a refused step, or that it was stopped. */
  notice?: string;
}

/** Folds one event into the reply being streamed. Session, error and done belong to the caller. */
export function applyHermesEvent(message: ChatMessage, event: HermesEvent): ChatMessage {
  switch (event.type) {
    case 'delta':
      return { ...message, content: message.content + event.text };
    case 'thinking':
      return { ...message, thinking: (message.thinking ?? '') + event.text };
    case 'denied':
      return { ...message, notice: event.text };
    case 'tool': {
      const tools = [...(message.tools ?? [])];
      if (event.state === 'started') {
        tools.push({ name: event.name, state: 'started', preview: event.preview });
        return { ...message, tools };
      }
      // Calls carry no id, so the oldest one still running under that name is the match.
      const index = tools.findIndex((tool) => tool.name === event.name && tool.state === 'started');
      if (index === -1) tools.push({ name: event.name, state: event.state });
      else tools[index] = { ...tools[index]!, state: event.state };
      return { ...message, tools };
    }
    default:
      return message;
  }
}

/** "mcp_vision_recent_events" or "mcp__vision__recent_events" -> "vision recent events". */
export function toolLabel(name: string): string {
  return name.replace(/^mcp_+/, '').replace(/_+/g, ' ').trim() || 'tool';
}
