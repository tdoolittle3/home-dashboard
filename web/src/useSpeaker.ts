import { useEffect, useRef, useState } from 'react';

/**
 * A 0.05 s silent wav. Playing it inside the mic press (a user gesture) is
 * what lets iPhone Safari play the reply later, when no gesture is in reach.
 */
const SILENCE =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQQAAACAgICA';

/**
 * Turns a markdown reply into something worth hearing: code, links, markup
 * and emoji go, the words stay.
 */
export function speakable(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[*_~#|]+/g, ' ')
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

/**
 * Splits off the complete sentences at the front of `text`; `rest` is the
 * still-growing tail. A newline in the source also ends a sentence, so list
 * items without full stops do not run together.
 */
export function takeSentences(text: string): { sentences: string[]; rest: string } {
  const sentences: string[] = [];
  // Sticky and lazy: "3.5" or "e.g." mid-sentence just extends the match.
  const pattern = /[\s\S]*?(?:[.!?]+["')\]]*(?=\s)|\n)/y;
  let end = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    end = pattern.lastIndex;
    const sentence = match[0].trim();
    if (/[\p{L}\p{N}]/u.test(sentence)) sentences.push(sentence);
  }
  return { sentences, rest: text.slice(end) };
}

/**
 * Reads the assistant's reply aloud through /api/tts (Kokoro on ladybird).
 * feed() takes the reply as it streams; every complete sentence is fetched as
 * soon as it exists (one request at a time, in order, so Kokoro's CPU works
 * on the next sentence while this one plays) and played back to back on one
 * audio element - no overlap. stop() drops everything queued or in flight.
 */
export function useSpeaker() {
  const [speaking, setSpeaking] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const stateRef = useRef({
    generation: 0,
    queued: 0, // characters of the cleaned reply already handed to the queue
    fetches: Promise.resolve() as Promise<unknown>,
    clips: [] as Promise<string | null>[],
    playing: false,
    controller: new AbortController(),
    urls: [] as string[],
  });

  useEffect(() => () => stop(), []);

  function audio(): HTMLAudioElement {
    audioRef.current ??= new Audio();
    return audioRef.current;
  }

  /** Call from inside a pointer/click handler, before any reply exists. */
  function unlock() {
    const element = audio();
    element.src = SILENCE;
    void element.play().catch(() => {});
  }

  function stop() {
    const state = stateRef.current;
    state.generation += 1;
    state.controller.abort();
    state.controller = new AbortController();
    state.queued = 0;
    state.fetches = Promise.resolve();
    state.clips = [];
    state.playing = false;
    state.urls.forEach((url) => URL.revokeObjectURL(url));
    state.urls = [];
    audioRef.current?.pause();
    setSpeaking(false);
  }

  function enqueue(sentence: string) {
    const state = stateRef.current;
    const { generation, controller } = state;
    const clip = state.fetches.then(async () => {
      if (generation !== state.generation) return null;
      try {
        const response = await fetch('/api/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: sentence }),
          signal: controller.signal,
        });
        if (!response.ok) return null;
        const url = URL.createObjectURL(await response.blob());
        state.urls.push(url);
        return url;
      } catch {
        return null;
      }
    });
    state.fetches = clip;
    state.clips.push(clip);
    setSpeaking(true);
    if (!state.playing) void playQueue(generation);
  }

  async function playQueue(generation: number) {
    const state = stateRef.current;
    state.playing = true;
    while (generation === state.generation && state.clips.length > 0) {
      const url = await state.clips.shift()!;
      if (generation !== state.generation) return;
      if (!url) continue;
      const element = audio();
      element.src = url;
      await new Promise<void>((resolve) => {
        element.onended = () => resolve();
        element.onerror = () => resolve();
        element.onpause = () => resolve();
        element.play().catch(() => resolve());
      });
      URL.revokeObjectURL(url);
      state.urls = state.urls.filter((u) => u !== url);
    }
    if (generation === state.generation) {
      state.playing = false;
      setSpeaking(false);
    }
  }

  /**
   * Hand over the reply so far (raw markdown, reasoning already split off).
   * `done` flushes the trailing fragment that never got its full stop.
   */
  function feed(reply: string, done: boolean) {
    const state = stateRef.current;
    const text = speakable(reply);
    // Cleaning can shorten already-queued text (a link closing up), so only
    // ever look at what lies past the last queued point.
    const pending = text.slice(state.queued);
    const { sentences, rest } = takeSentences(pending);
    sentences.forEach(enqueue);
    state.queued = text.length - rest.length;
    if (done && /[\p{L}\p{N}]/u.test(rest)) {
      enqueue(rest.trim());
      state.queued = text.length;
    }
  }

  return { speaking, unlock, stop, feed };
}
