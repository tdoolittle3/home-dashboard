import { describe, expect, it } from 'vitest';
import { applyHermesEvent, toolLabel, type ChatMessage, type HermesEvent } from '../src/hermesEvents';

const play = (...events: HermesEvent[]): ChatMessage =>
  events.reduce(applyHermesEvent, { role: 'assistant', content: '' } as ChatMessage);

describe('applyHermesEvent', () => {
  it('builds the answer and keeps reasoning apart from it', () => {
    expect(
      play({ type: 'thinking', text: 'hm' }, { type: 'delta', text: 'He' }, { type: 'delta', text: 'llo' }),
    ).toMatchObject({ content: 'Hello', thinking: 'hm' });
  });

  it('settles the oldest running call of the same name, keeping its preview', () => {
    const { tools } = play(
      { type: 'tool', name: 'web', state: 'started', preview: 'a' },
      { type: 'tool', name: 'web', state: 'started', preview: 'b' },
      { type: 'tool', name: 'web', state: 'failed' },
    );
    expect(tools).toEqual([
      { name: 'web', state: 'failed', preview: 'a' },
      { name: 'web', state: 'started', preview: 'b' },
    ]);
  });
});

describe('toolLabel', () => {
  it('reads tool names as words', () => {
    expect(toolLabel('mcp__vision__recent_events')).toBe('vision recent events');
    expect(toolLabel('mcp_vision_search')).toBe('vision search');
    expect(toolLabel('web_search')).toBe('web search');
  });
});
