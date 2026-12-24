import { formatUptime } from '../format';
import type { CoverageRow, HostHealth, MonitoringSummary, Problem, SourceResult } from '../types';
import { Panel } from './Panel';

interface MonitoringPanelProps {
  title: string;
  result: SourceResult<MonitoringSummary> | null;
  /** Browser-facing Grafana root; section headings link into its dashboards when set. */
  grafanaUrl?: string;
}

type Tone = 'ok' | 'warn' | 'crit' | 'none';

/** Same bands as the Grafana coverage grid: green full, orange partial, red little or none. */
export function coverageTone(value: number | null): Tone {
  if (value === null) return 'none';
  if (value >= 0.95) return 'ok';
  if (value >= 0.5) return 'warn';
  return 'crit';
}

function pct(value: number | null): string {
  return value === null ? '-' : `${Math.round(value * 100)}%`;
}

function toneAbove(value: number | null, warn: number, crit: number): Tone {
  if (value === null) return 'none';
  if (value >= crit) return 'crit';
  if (value >= warn) return 'warn';
  return 'ok';
}

function hourLabel(index: number, total: number): string {
  const hoursAgo = total - 1 - index;
  return hoursAgo === 0 ? 'this hour' : `${hoursAgo}h ago`;
}

function SectionTitle({ children, href }: { children: string; href: string | null }) {
  return (
    <h3 className="mon__section">
      {href ? (
        <a href={href} target="_blank" rel="noreferrer">
          {children} <span aria-hidden="true">↗</span>
        </a>
      ) : (
        children
      )}
    </h3>
  );
}

function Coverage({ rows, windowHours }: { rows: CoverageRow[]; windowHours: number }) {
  if (rows.length === 0) return <p className="mon__empty">No coverage data yet.</p>;
  return (
    <div className="mon__coverage">
      {rows.map((row) => (
        <div key={row.camera} className="mon__cov-row">
          <span className="mon__cov-name">{row.camera}</span>
          <span className="mon__strip" role="img" aria-label={`${row.camera}: ${pct(row.average)} recorded over ${windowHours} hours`}>
            {row.hours.map((cell, index) => (
              <span
                key={index}
                className={`mon__cell mon__cell--${coverageTone(cell)}`}
                title={`${hourLabel(index, row.hours.length)}: ${cell === null ? 'no data' : pct(cell)}`}
              />
            ))}
          </span>
          <span className={`mon__cov-avg mon__tone--${coverageTone(row.average)}`}>{pct(row.average)}</span>
        </div>
      ))}
    </div>
  );
}

function Hosts({ hosts }: { hosts: HostHealth[] }) {
  if (hosts.length === 0) return <p className="mon__empty">No hosts reporting.</p>;
  return (
    <div className="mon__hosts">
      {hosts.map((host) => (
        <div key={host.host} className="mon__host">
          <div className="mon__host-head">
            <span className={`mon__dot mon__dot--${host.up ? 'ok' : 'crit'}`} />
            <span className="mon__host-name">{host.host}</span>
            <span className="mon__host-meta">{host.up ? `up ${formatUptime(host.uptimeSeconds)}` : 'unreachable'}</span>
          </div>
          <div className="mon__stats">
            <span className={`mon__stat mon__tone--${toneAbove(host.cpu, 0.8, 0.95)}`}>CPU {pct(host.cpu)}</span>
            <span className={`mon__stat mon__tone--${toneAbove(host.memory, 0.85, 0.95)}`}>RAM {pct(host.memory)}</span>
            {host.maxTempC !== null ? (
              <span className={`mon__stat mon__tone--${toneAbove(host.maxTempC, 75, 85)}`}>{Math.round(host.maxTempC)}°C</span>
            ) : null}
            {host.gpus.map((gpu) => (
              <span key={gpu.name} className={`mon__stat mon__tone--${toneAbove(gpu.tempC, 75, 85)}`}>
                {gpu.name.split(' ')[0]} {gpu.tempC === null ? '-' : `${Math.round(gpu.tempC)}°C`}
                {gpu.powerW !== null ? ` · ${Math.round(gpu.powerW)} W` : ''}
              </span>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

const KIND_LABEL: Record<Problem['kind'], string> = {
  camera: 'camera errors',
  restarts: '(re)starts',
  errors: 'error lines',
};

function Problems({ problems, logsAvailable, windowHours }: { problems: Problem[]; logsAvailable: boolean; windowHours: number }) {
  return (
    <>
      {problems.length === 0 ? (
        <p className="mon__empty">Nothing in the last {windowHours} hours (single deploy restarts not counted).</p>
      ) : (
        <div className="rows rows--tight">
          {problems.map((problem) => (
            <div key={`${problem.kind}:${problem.host}:${problem.name}`} className="row">
              <span className="row__label">
                {problem.name}
                <span className="mon__host-tag">
                  {' '}
                  {KIND_LABEL[problem.kind]}
                  {problem.host ? ` · ${problem.host}` : ''}
                </span>
              </span>
              <span className={`row__value${problem.kind === 'camera' ? ' row__value--alert' : ''}`}>{problem.count}</span>
            </div>
          ))}
        </div>
      )}
      {!logsAvailable ? <p className="mon__note">Log counts unavailable (Loki not reachable).</p> : null}
    </>
  );
}

/**
 * A glanceable digest of the Prometheus/Loki stack: last-24 h recording
 * coverage per camera (the same bands as Grafana's grid), host health, and
 * what restarted or logged errors. Each section links to the full Grafana
 * dashboard; this panel never tries to be Grafana.
 */
export function MonitoringPanel({ title, result, grafanaUrl }: MonitoringPanelProps) {
  const link = (path: string) => (grafanaUrl ? `${grafanaUrl}${path}` : null);

  if (!result) {
    return (
      <Panel title={title}>
        <p className="mon__empty">Not configured (PROMETHEUS_BASE_URL unset).</p>
      </Panel>
    );
  }
  if (!result.ok) {
    return (
      <Panel title={title} aside="unavailable">
        <p className="mon__empty">{result.error}</p>
      </Panel>
    );
  }

  const data = result.data;
  const worst = data.coverage.reduce<number | null>(
    (min, row) => (row.average === null ? min : min === null ? row.average : Math.min(min, row.average)),
    null,
  );
  const down = data.hosts.filter((host) => !host.up).length;
  const aside = down > 0 ? `${down} host${down > 1 ? 's' : ''} down` : `last ${data.windowHours} h`;

  return (
    <Panel title={title} aside={aside} className="mon">
      <SectionTitle href={link('/d/cameras/cameras')}>Recording coverage</SectionTitle>
      <Coverage rows={data.coverage} windowHours={data.windowHours} />
      {worst !== null && worst < 0.95 ? (
        <p className="mon__note">Lowest camera recorded {pct(worst)} of the last {data.windowHours} hours.</p>
      ) : null}

      <SectionTitle href={link('/d/homelab-overview/homelab-overview')}>Hosts</SectionTitle>
      <Hosts hosts={data.hosts} />

      <SectionTitle href={link('/d/logs/logs')}>Recent problems</SectionTitle>
      <Problems problems={data.problems} logsAvailable={data.logsAvailable} windowHours={data.windowHours} />
    </Panel>
  );
}
