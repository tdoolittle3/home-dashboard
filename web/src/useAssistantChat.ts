import { useEffect, useRef, useState } from 'react';
import { applyHermesEvent, type ChatMessage, type HermesEvent } from './hermesEvents';

export type { ChatMessage } from './hermesEvents';

/** 'quick' is the bare model on snibbly; 'hermes' is the agent, slower but with tools and memory. */
export type ChatMode = 'quick' | 'hermes';

const MODE_KEY = 'assistant-mode';
/** /api/chat refuses more than 40 messages; an odd count keeps a user turn first. */
const QUICK_HISTORY = 39;

/** On a shared screen the next person should not find the last one's conversation. */
const IDLE_RESET_MS = 30 * 60_000;
const IDLE_CHECK_MS = 30_000;

/** One OpenAI-style streaming chunk, trimmed to the fields the chat reads. */
interface ChatChunk {
  choices?: { delta?: { content?: string; reasoning_content?: string } }[];
}

function storedMode(): ChatMode {
  try {
    return localStorage.getItem(MODE_KEY) === 'quick' ? 'quick' : 'hermes';
  } catch {
    return 'hermes';
  }
}

/** The JSON payloads of an SSE body, one per `data:` line. */
async function* readData(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const data = line.slice(6).trim();
      if (!data || data === '[DONE]') continue;
      try {
        yield JSON.parse(data);
      } catch {
        // Not a payload this chat understands.
      }
    }
  }
}

const isBlank = (message: ChatMessage) => message.content === '' && !message.tools?.length && !message.notice;

/**
 * The assistant conversation, owned by App rather than the chat overlay so the
 * floating mic can speak into it whether or not the chat is on screen, and so
 * a long Hermes turn carries on when the overlay is closed.
 *
 * The two backends keep history in different places: the quick model gets the
 * whole conversation posted every turn, while Hermes stores its own and is
 * only sent the new message and a session id. Switching between them therefore
 * starts a new chat. reset() is that new chat, and also happens after half an
 * hour without a turn; stop() ends the reply in flight
 * and keeps what arrived. Both abort the fetch, which the server passes on.
 */
export function useAssistantChat(hermesAvailable: boolean) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preferred, setPreferred] = useState<ChatMode>(storedMode);
  const mode: ChatMode = hermesAvailable ? preferred : 'quick';
  const abortRef = useRef<AbortController | null>(null);
  const sessionRef = useRef<string | null>(null);

  // Leaving the page mid-reply aborts the fetch like reset() would.
  useEffect(() => () => abortRef.current?.abort(), []);

  async function send(spoken: string) {
    const text = spoken.trim();
    if (!text || busy) return;
    setError(null);
    const history: ChatMessage[] = [...messages, { role: 'user', content: text }];
    setMessages([...history, { role: 'assistant', content: '' }]);
    setBusy(true);

    const controller = new AbortController();
    abortRef.current = controller;
    /** Changes the reply being streamed, unless this turn has been stopped or replaced. */
    const update = (change: (reply: ChatMessage) => ChatMessage) => {
      if (abortRef.current !== controller) return;
      setMessages((current) => {
        const last = current[current.length - 1];
        return last?.role === 'assistant' ? [...current.slice(0, -1), change(last)] : current;
      });
    };

    try {
      const response = await fetch(mode === 'hermes' ? '/api/chat/hermes' : '/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          mode === 'hermes'
            ? { message: text, sessionId: sessionRef.current ?? undefined }
            : {
                messages: history
                  .filter((message) => message.content !== '')
                  .slice(-QUICK_HISTORY)
                  .map(({ role, content }) => ({ role, content })),
              },
        ),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        const detail = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(detail?.error ?? `the server returned ${response.status}`);
      }

      let finished = mode === 'quick';
      for await (const payload of readData(response.body)) {
        if (mode === 'hermes') {
          const event = payload as HermesEvent;
          if (event.type === 'session') {
            if (abortRef.current === controller) sessionRef.current = event.id;
          } else if (event.type === 'error') throw new Error(event.message);
          else if (event.type === 'done') finished = true;
          else update((reply) => applyHermesEvent(reply, event));
        } else {
          const delta = (payload as ChatChunk).choices?.[0]?.delta;
          const content = delta?.content ?? '';
          const reasoning = delta?.reasoning_content ?? '';
          if (content || reasoning) {
            update((reply) => ({
              ...reply,
              content: reply.content + content,
              thinking: (reply.thinking ?? '') + reasoning,
            }));
          }
        }
      }
      if (!finished) throw new Error('the reply was cut off before Hermes finished');
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : String(err));
        // Drop the placeholder if nothing ever arrived, so a failed turn
        // leaves the user's message as the last thing said.
        setMessages((current) => {
          const last = current[current.length - 1];
          return last?.role === 'assistant' && isBlank(last) ? current.slice(0, -1) : current;
        });
      }
    } finally {
      // After a stop or reset the next turn may already own these.
      if (abortRef.current === controller) {
        setBusy(false);
        abortRef.current = null;
      }
    }
  }

  function abort() {
    const controller = abortRef.current;
    abortRef.current = null;
    controller?.abort();
    setBusy(false);
  }

  function stop() {
    if (!abortRef.current) return;
    abort();
    setMessages((current) => {
      const last = current[current.length - 1];
      return last?.role === 'assistant' ? [...current.slice(0, -1), { ...last, notice: 'Stopped' }] : current;
    });
  }

  function reset() {
    abort();
    sessionRef.current = null;
    setMessages([]);
    setError(null);
  }

  // Counts from the last message or finished reply, never during one. Checked
  // against the clock rather than one long timer, which a sleeping tablet pauses.
  useEffect(() => {
    if (busy || (messages.length === 0 && !error)) return;
    const idleSince = Date.now();
    const timer = window.setInterval(() => {
      if (Date.now() - idleSince >= IDLE_RESET_MS) reset();
    }, IDLE_CHECK_MS);
    return () => clearInterval(timer);
  }, [messages, busy, error]);

  function setMode(next: ChatMode) {
    if (next === mode) return;
    reset();
    setPreferred(next);
    try {
      localStorage.setItem(MODE_KEY, next);
    } catch {
      // Private browsing: the choice lasts until the page reloads.
    }
  }

  return { messages, busy, error, mode, send, stop, reset, setMode };
}
