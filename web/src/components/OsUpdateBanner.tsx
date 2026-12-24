import { useEffect, useState } from 'react';
import { formatCountdown, formatStart, upcomingOsUpdates } from '../osUpdates';
import type { EntitySnapshot, OsUpdateRef } from '../types';

const TICK_MS = 30_000;

interface OsUpdateBannerProps {
  refs: OsUpdateRef[] | undefined;
  entities: Record<string, EntitySnapshot>;
}

/** Warns ahead of a server's automatic OS update; renders nothing the rest of the month. */
export function OsUpdateBanner({ refs, entities }: OsUpdateBannerProps) {
  // The sensors barely change, so the clock is what brings the banner in and out.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const upcoming = upcomingOsUpdates(refs, entities, now);
  if (upcoming.length === 0) return null;

  return (
    <section className="osupdate" aria-labelledby="osupdate-title">
      <h2 id="osupdate-title" className="osupdate__title">
        {upcoming.length > 1 ? 'OS updates coming up' : 'OS update coming up'}
      </h2>
      <ul className="osupdate__list">
        {upcoming.map(({ ref, at }) => (
          <li key={ref.entity_id}>
            <span className="osupdate__when">
              <strong>{ref.name}</strong> · {formatStart(at)} · {formatCountdown(at, now)}
            </span>{' '}
            <span className="osupdate__affects">{ref.affects} may be down for a few minutes.</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
