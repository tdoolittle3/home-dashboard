import type { ServiceLink } from '../config.js';
import { fetchWithTimeout } from './http.js';

export interface LinkHealth {
  label: string;
  up: boolean;
  /** HTTP status when something answered; null when the connection failed. */
  status: number | null;
  latencyMs: number | null;
  /** Why the dot is red when down. */
  error: string | null;
}

const TIMEOUT_MS = 4_000;

/**
 * A reverse proxy answering for a dead backend. Any other status - a 401, a
 * redirect, even a 500 - is still the service itself talking, but these three
 * are the proxy saying nobody is home. ladybird's serve-probe answers 503 for the
 * same reason: a tailscale-served link it checked for us is down.
 */
const GATEWAY_DOWN = new Set([502, 503, 504]);

/**
 * Liveness pings for the generic link tiles. "Up" means the service answered
 * HTTP - a 401 or a redirect is still a running service, so the status code is
 * reported but only a refused connection, a timeout or a gateway error (the
 * proxy covering for a dead backend) turns the dot red. One bad target
 * degrades one tile, so each ping catches its own error rather than the set
 * sharing a toResult.
 */
export function createLinkHealthSource(links: ServiceLink[]): () => Promise<LinkHealth[]> {
  const targets = links.filter((link) => link.health !== undefined);

  return async () =>
    Promise.all(
      targets.map(async (link): Promise<LinkHealth> => {
        const started = Date.now();
        try {
          const response = await fetchWithTimeout(link.health as string, { timeoutMs: TIMEOUT_MS });
          // The body is irrelevant; drain it so the socket is released.
          await response.arrayBuffer().catch(() => undefined);
          const { status } = response;
          const latencyMs = Date.now() - started;
          if (GATEWAY_DOWN.has(status)) {
            return { label: link.label, up: false, status, latencyMs, error: `HTTP ${status} from the proxy` };
          }
          return { label: link.label, up: true, status, latencyMs, error: null };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { label: link.label, up: false, status: null, latencyMs: null, error: message };
        }
      }),
    );
}
