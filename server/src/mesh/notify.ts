import { fetchWithTimeout } from '../sources/http.js';
import type { MeshClient, MeshMessage } from './client.js';

export interface MeshNtfyConfig {
  /** ntfy server origin, e.g. http://192.168.0.13:8090 */
  url: string;
  topic: string;
  token: string | null;
}

const BROADCAST = 4_294_967_295;

/**
 * Pushes texts heard on the HOME channel (and DMs addressed to the gateway)
 * to an ntfy topic, so a message from the mesh reaches phones and the TV
 * banner overlay instead of waiting for someone to open the panel. The public
 * channel is deliberately left out: strangers chatting on LongFast are not
 * house alerts.
 *
 * Published as ntfy's JSON body rather than headers - node names are free
 * text (emoji included) and HTTP header values cannot carry them.
 */
export function registerMeshNotifier(
  mesh: MeshClient,
  ntfy: MeshNtfyConfig,
  home: { channel: string; gatewayNode: number | null },
  log: (message: string, extra?: unknown) => void,
): () => void {
  const wanted = (message: MeshMessage): boolean => {
    if (message.to !== BROADCAST) return home.gatewayNode !== null && message.to === home.gatewayNode;
    return message.channelName === home.channel;
  };

  return mesh.addTextListener((message, sender) => {
    if (!wanted(message)) return;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (ntfy.token) headers['Authorization'] = `Bearer ${ntfy.token}`;
    fetchWithTimeout(`${ntfy.url}/`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        topic: ntfy.topic,
        title: `Mesh · ${sender}`,
        message: message.text,
        priority: 3,
      }),
    })
      .then((response) => {
        if (!response.ok) log(`ntfy refused a mesh alert: ${response.status}`);
      })
      .catch((error: unknown) => log('Could not push a mesh alert to ntfy', error));
  });
}
