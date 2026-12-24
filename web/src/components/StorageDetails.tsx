import { formatMb, formatNumber } from '../format';
import { datasetLabel, describePolicy, MIB, policyDetails, type MountGroup } from '../storage';
import type { CameraStorage, HostDisk, StorageSummary } from '../types';

const TIERS = [
  { key: 'full', label: 'everything' },
  { key: 'motion', label: 'motion' },
  { key: 'event', label: 'events' },
] as const;

function size(bytes: number | null): string {
  return bytes === null ? '-' : formatMb(bytes / MIB);
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function percent(part: number, whole: number): string {
  return whole > 0 ? `${formatNumber((part / whole) * 100)}%` : '-';
}

/** What to draw for a camera: its tiers when known, otherwise its whole usage as one piece. */
function segments(camera: CameraStorage): { key: string; label: string; bytes: number }[] {
  const { tiers } = camera;
  if (tiers) {
    return TIERS.map(({ key, label }) => ({ key, label, bytes: tiers[key] })).filter((segment) => segment.bytes > 0);
  }
  return camera.usageBytes ? [{ key: 'all', label: 'recordings', bytes: camera.usageBytes }] : [];
}

function Camera({
  camera,
  label,
  widest,
  diskBytes,
}: {
  camera: CameraStorage;
  label: string;
  widest: number;
  diskBytes: number | null;
}) {
  const parts = segments(camera);
  const facts = [
    camera.usageBytes !== null && diskBytes ? `${percent(camera.usageBytes, diskBytes)} of the disk` : null,
    camera.bytesPerHour ? `records about ${size(camera.bytesPerHour)} an hour` : null,
  ].filter((fact) => fact !== null);

  return (
    <li className="footage__item">
      <div className="footage__head">
        <span className="footage__name">{label}</span>
        <span className="footage__size">{size(camera.usageBytes)}</span>
      </div>
      <div>{camera.policy ? describePolicy(camera.policy) : 'Retention unknown'}</div>
      {parts.length > 0 ? (
        <div
          className="footage__bar"
          role="img"
          aria-label={`${label}: ${parts.map((part) => `${part.label} ${size(part.bytes)}`).join(', ')}`}
        >
          {parts.map((part) => (
            <span
              key={part.key}
              className={`footage__seg footage__seg--${part.key}`}
              style={{ width: `${(part.bytes / widest) * 100}%` }}
              title={`${part.label}: ${size(part.bytes)}`}
            />
          ))}
        </div>
      ) : null}
      {camera.tiers ? (
        <div className="footage__tiers">
          {parts.map((part) => (
            <span key={part.key} className="footage__tier">
              <span className={`footage__swatch footage__swatch--${part.key}`} aria-hidden="true" />
              {part.label} {size(part.bytes)}
            </span>
          ))}
        </div>
      ) : null}
      {facts.length > 0 ? <div className="footage__fine">{facts.join(' · ')}</div> : null}
      {camera.policy ? <div className="footage__fine">{sentence(policyDetails(camera.policy).join(' · '))}</div> : null}
    </li>
  );
}

function Footage({
  cameras,
  labels,
  diskBytes,
}: {
  cameras: CameraStorage[];
  labels: Record<string, string>;
  diskBytes: number | null;
}) {
  const totals = cameras.map((camera) => segments(camera).reduce((sum, part) => sum + part.bytes, 0));
  const widest = Math.max(...totals, 1);
  return (
    <>
      <h3 className="subhead">Camera footage</h3>
      <ul className="footage">
        {cameras.map((camera) => (
          <Camera
            key={camera.name}
            camera={camera}
            label={labels[camera.name] ?? camera.name}
            widest={widest}
            diskBytes={diskBytes}
          />
        ))}
      </ul>

      <h3 className="subhead">How footage ages out</h3>
      <dl className="footage__rules">
        <div>
          <dt>Everything:</dt> <dd>at first all footage is kept, whether or not anything moved.</dd>
        </div>
        <div>
          <dt>Motion:</dt>{' '}
          <dd>
            after that, only stretches with some movement stay. Wind, snow and changing light all count, so on a bad
            week this can take nearly as much space as keeping everything.
          </dd>
        </div>
        <div>
          <dt>Events:</dt> <dd>footage around a person, car or other tracked object stays longest.</dd>
        </div>
        <div>
          <dt>Snapshots:</dt> <dd>still pictures of events. They are tiny, so they are kept far longer.</dd>
        </div>
      </dl>
    </>
  );
}

/** Everything on one host's disk as rows, including the shares too small for a wedge of the pie. */
function Breakdown({ disk, title }: { disk: HostDisk; title: string }) {
  const used = disk.sizeBytes - disk.freeBytes;
  const known = disk.datasets.reduce((sum, dataset) => sum + dataset.bytes, 0);
  const rest = used - known;
  const reserved = disk.freeBytes - disk.availBytes;
  const rows = [
    ...disk.datasets.map((dataset) => ({ key: `d:${dataset.name}`, label: datasetLabel(dataset.name), bytes: dataset.bytes })),
    ...(disk.datasets.length > 0 && rest > 0 ? [{ key: 'rest', label: 'Everything else', bytes: rest }] : []),
  ];
  return (
    <>
      <h3 className="subhead">On {title}'s disk</h3>
      <ul className="rows rows--tight">
        {rows.map((row) => (
          <li key={row.key} className="row breakdown__row">
            <span className="row__label">{row.label}</span>
            <span className="row__value">{size(row.bytes)}</span>
            <span className="breakdown__pct">{percent(row.bytes, disk.sizeBytes)}</span>
          </li>
        ))}
        {[
          { label: 'Total used', bytes: used },
          { label: 'Free', bytes: disk.availBytes },
          ...(reserved > 0 ? [{ label: 'Reserved for the system', bytes: reserved }] : []),
        ].map((row) => (
          <li key={row.label} className="row breakdown__row breakdown__row--total">
            <span className="row__label">{row.label}</span>
            <span className="row__value">{size(row.bytes)}</span>
            <span className="breakdown__pct">{percent(row.bytes, disk.sizeBytes)}</span>
          </li>
        ))}
      </ul>
      {disk.datasets.length === 0 ? (
        <p className="storage__note">No breakdown of what is using it yet.</p>
      ) : null}
    </>
  );
}

interface StorageDetailsProps {
  storage: StorageSummary | null;
  /** Extra hosts drawn as pies: always broken down, even without datasets. */
  hosts: string[];
  hostTitle: (host: string) => string;
  cameraLabels: Record<string, string>;
  /** Size of the disk the recordings sit on. */
  diskBytes: number | null;
  otherMounts: MountGroup[];
}

/** The storage panel's fold: what each camera keeps and costs, then what fills each host's disk. */
export function StorageDetails({ storage, hosts, hostTitle, cameraLabels, diskBytes, otherMounts }: StorageDetailsProps) {
  const disks = (storage?.hosts ?? []).filter((disk) => hosts.includes(disk.host) || disk.datasets.length > 0);
  return (
    <>
      {storage?.problems.map((problem) => (
        <p key={problem} className="storage__note storage__note--warn">
          {problem}
        </p>
      ))}

      {storage && storage.cameras.length > 0 ? (
        <Footage cameras={storage.cameras} labels={cameraLabels} diskBytes={diskBytes} />
      ) : null}

      {disks.map((disk) => (
        <Breakdown key={disk.host} disk={disk} title={hostTitle(disk.host)} />
      ))}

      {otherMounts.length > 0 ? (
        <>
          <h3 className="subhead">Other mounts</h3>
          <ul className="rows rows--tight">
            {otherMounts.map((group) => (
              <li key={group.mount} className="row">
                <span className="row__label">{[group.mount, ...group.alsoServes].join(', ')}</span>
                <span className="row__value">{formatMb(group.usedMb)} used</span>
                <span className="row__meta">{formatMb(group.freeMb)} free</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      <p className="storage__note">
        Sizes here are in GiB. The storage guard counts in GB, where the same amount reads about 7% higher.
      </p>
    </>
  );
}
