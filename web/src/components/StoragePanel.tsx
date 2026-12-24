import { formatMb, formatRelative, formatState, isProblem, labelFor } from '../format';
import { datasetLabel, guardState, MIB, splitStorage, toMb } from '../storage';
import type { EntityRef, EntitySnapshot, FrigateSummary, HostDisk, SourceResult, StorageSummary } from '../types';
import { Collapsible } from './Collapsible';
import { DiskPie } from './DiskPie';
import { Panel } from './Panel';
import { StorageDetails } from './StorageDetails';

interface StoragePanelProps {
  title: string;
  refs: EntityRef[];
  entities: Record<string, EntitySnapshot>;
  frigate: SourceResult<FrigateSummary> | null;
  storage?: SourceResult<StorageSummary> | null;
  /** The host Frigate's disk is in; titles its pie. */
  diskHost?: string;
  /** More hosts to draw a root-disk pie for. */
  hosts?: string[];
  cameraLabels?: Record<string, string>;
  /** The fold's state, for a parent that must keep it across a remount. */
  detailsOpen?: boolean;
  onDetailsOpenChange?: (open: boolean) => void;
  /** /tv: the first pie beside the status, nothing that needs a press or more height. */
  compact?: boolean;
}

function hostTitle(host: string): string {
  return host.charAt(0).toUpperCase() + host.slice(1);
}

function Guard({ entity }: { entity: EntitySnapshot | undefined }) {
  const guard = guardState(entity);
  const since = guard.level === 'ok' || !entity?.lastChanged ? null : `since ${formatRelative(entity.lastChanged)}`;
  const sub = [guard.reason, since].filter((part) => part !== null).join(' · ');
  return (
    <div className={`health health--${guard.level}`}>
      <span className="health__title">{guard.title}</span>
      {sub ? <span className="health__sub">{sub}</span> : null}
    </div>
  );
}

function HostPie({ host, disk, error }: { host: string; disk: HostDisk | undefined; error: string | null }) {
  if (!disk) {
    return (
      <div className="disk">
        <h3 className="disk__title">{hostTitle(host)}</h3>
        <p className="empty">{error ?? 'No disk figures from this host yet.'}</p>
      </div>
    );
  }
  return (
    <div>
      <DiskPie
        title={hostTitle(host)}
        mount="/"
        totalMb={disk.sizeBytes / MIB}
        usedMb={(disk.sizeBytes - disk.freeBytes) / MIB}
        freeMb={disk.availBytes / MIB}
        carve={disk.datasets.map((dataset) => ({ label: datasetLabel(dataset.name), megabytes: dataset.bytes / MIB }))}
      />
      {disk.stale ? (
        <p className="storage__note storage__note--warn">
          Not answering now. Last known figures
          {disk.seenAt === null ? '' : `, from ${formatRelative(new Date(disk.seenAt * 1000).toISOString())}`}.
        </p>
      ) : null}
    </div>
  );
}

/**
 * Where the disks stand at a glance - the storage guard's verdict and one pie
 * per host - with the why behind a fold: what each camera keeps and costs, and
 * what fills each disk.
 *
 * The first pie is Frigate's view of its own mount with Home Assistant's size
 * sensors carved into it; the others are root filesystems from Prometheus. HA
 * reports decimal GB and the rest are binary, so everything is converted and
 * shown in GiB.
 */
export function StoragePanel({
  title,
  refs,
  entities,
  frigate,
  storage = null,
  diskHost,
  hosts = [],
  cameraLabels = {},
  detailsOpen,
  onDetailsOpenChange,
  compact = false,
}: StoragePanelProps) {
  const { disk, others } = frigate?.ok ? splitStorage(frigate.data.storage) : { disk: undefined, others: [] };

  // slice refs become wedges of the pie; the rest stay text rows. A slice
  // sensor with no pie to live in (Frigate down) or no readable size falls
  // back to a row rather than silently vanishing from the panel.
  const asWedge = (ref: EntityRef) => disk !== undefined && ref.slice === true && toMb(entities[ref.entity_id]) !== null;
  const carve = refs.filter(asWedge).map((ref) => ({
    label: labelFor(ref, entities[ref.entity_id]),
    megabytes: toMb(entities[ref.entity_id]) as number,
  }));
  const isGuard = (ref: EntityRef) => ref.entity_id.startsWith('binary_sensor.');
  const guards = refs.filter(isGuard);
  const rowRefs = refs.filter((ref) => !asWedge(ref) && !isGuard(ref));

  const status = guards.map((ref) => <Guard key={ref.entity_id} entity={entities[ref.entity_id]} />);
  const pie = disk ? (
    <DiskPie
      title={diskHost ? hostTitle(diskHost) : undefined}
      mount={disk.mount}
      alsoServes={disk.alsoServes}
      totalMb={disk.totalMb}
      usedMb={disk.usedMb}
      freeMb={disk.freeMb}
      carve={carve}
    />
  ) : null;
  const rows =
    rowRefs.length > 0 ? (
      <ul className="rows">
        {rowRefs.map((ref) => {
          const entity = entities[ref.entity_id];
          return (
            <li key={ref.entity_id} className="row">
              <span className="row__label">{labelFor(ref, entity)}</span>
              <span className={isProblem(entity) ? 'row__value row__value--alert' : 'row__value'}>
                {formatState(entity)}
              </span>
              <span className="row__meta">{formatRelative(entity?.lastChanged ?? null)}</span>
            </li>
          );
        })}
      </ul>
    ) : null;

  if (compact) {
    return (
      <Panel title={title}>
        <div className="storage">
          <div className={pie ? 'storage__grid storage__grid--pair' : 'storage__grid'}>
            {pie ? <div className="storage__lead">{pie}</div> : null}
            <div className="storage__detail">
              {status}
              {rows}
            </div>
          </div>
        </div>
      </Panel>
    );
  }

  const summary = storage?.ok ? storage.data : null;
  const hostError = storage && !storage.ok ? storage.error : null;
  const pieCount = (pie ? 1 : 0) + hosts.length;

  return (
    <Panel title={title}>
      <div className="storage">
        <div className="storage__glance">
          {status}
          {pieCount > 0 ? (
            <div className={pieCount > 1 ? 'storage__pies storage__pies--pair' : 'storage__pies'}>
              {pie}
              {hosts.map((host) => (
                <HostPie
                  key={host}
                  host={host}
                  disk={summary?.hosts.find((candidate) => candidate.host === host)}
                  error={hostError}
                />
              ))}
            </div>
          ) : null}
          {frigate && !frigate.ok ? <p className="storage__note storage__note--warn">{frigate.error}</p> : null}
          {rows}
        </div>

        {summary || others.length > 0 ? (
          <Collapsible label="cameras & breakdown" open={detailsOpen} onOpenChange={onDetailsOpenChange}>
            <StorageDetails
              storage={summary}
              hosts={hosts}
              hostTitle={hostTitle}
              cameraLabels={cameraLabels}
              diskBytes={disk ? disk.totalMb * MIB : null}
              otherMounts={others}
            />
          </Collapsible>
        ) : null}
      </div>
    </Panel>
  );
}
