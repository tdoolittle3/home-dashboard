import { useEffect, useRef, useState } from 'react';
import { AdsbPanel } from './components/AdsbPanel';
import { AssistantModal, splitThink } from './components/AssistantModal';
import { CamerasPanel } from './components/CamerasPanel';
import { ControlsPanel } from './components/ControlsPanel';
import { DnsPanel } from './components/DnsPanel';
import { EntitiesPanel } from './components/EntitiesPanel';
import { InferencePanel } from './components/InferencePanel';
import { Masonry } from './components/Masonry';
import { MonitoringPanel } from './components/MonitoringPanel';
import { MediaPanel } from './components/MediaPanel';
import { MicFab } from './components/MicFab';
import { MeshPanel } from './components/MeshPanel';
import { OsUpdateBanner } from './components/OsUpdateBanner';
import { PhotosPanel } from './components/PhotosPanel';
import { RestartFooter } from './components/RestartFooter';
import { ServicesPanel } from './components/ServicesPanel';
import { StoragePanel } from './components/StoragePanel';
import { SystemPanel } from './components/SystemPanel';
import { UpsPanel } from './components/UpsPanel';
import { UptimePanel } from './components/UptimePanel';
import { formatRelative, formatState } from './format';
import type { Panel } from './types';
import { useAssistantChat } from './useAssistantChat';
import { useDashboard } from './useDashboard';
import { useMediaQuery } from './useMediaQuery';
import { useSpeaker } from './useSpeaker';

const STREAM_LABEL: Record<string, string> = {
  connecting: 'connecting',
  live: 'live',
  offline: 'reconnecting',
};

export function App() {
  const { snapshot, stream, error, reload } = useDashboard();
  // Desktop widths deal the panels into balanced columns; below 901px the
  // single stacked column the phone layout was built around stays as it is.
  const desktop = useMediaQuery('(min-width: 901px)');
  const wide = useMediaQuery('(min-width: 1500px)');
  const [chatOpen, setChatOpen] = useState(false);
  // Held here, not in the panel: opening this tall fold makes the desktop
  // columns re-deal, and a panel that changes column remounts and forgets.
  const [storageOpen, setStorageOpen] = useState(false);
  const chat = useAssistantChat(snapshot?.hermes ?? false);
  const speaker = useSpeaker();
  // Only a turn that began at the mic is answered out loud; typing stays quiet.
  const voiceTurnRef = useRef(false);

  const lastMessage = chat.messages[chat.messages.length - 1];
  const replySoFar = lastMessage?.role === 'assistant' ? splitThink(lastMessage.content).answer : '';
  useEffect(() => {
    if (!voiceTurnRef.current || !replySoFar) return;
    speaker.feed(replySoFar, !chat.busy);
    if (!chat.busy) voiceTurnRef.current = false;
  }, [replySoFar, chat.busy]);

  /** Stops any spoken reply, and keeps the rest of this one from being read out. */
  const hush = () => {
    voiceTurnRef.current = false;
    speaker.stop();
  };

  if (!snapshot) {
    return (
      <main className="shell">
        <div className="placeholder">
          {error ? (
            <>
              <p className="text-alert">{error}</p>
              <button type="button" className="toggle" onClick={reload}>
                Retry
              </button>
            </>
          ) : (
            <p>Loading…</p>
          )}
        </div>
      </main>
    );
  }

  const { dashboard, entities, sources, ha, mesh, hostRestart } = snapshot;

  // Cameras lead the page in a full-width row of their own. Below it, on a
  // phone, the side stack (controls, then services) comes first so the switches
  // sit right under the cameras, then every other panel in the order
  // config/dashboard.json lists them. On a desktop the side stack heads the
  // last column and the rest are dealt into balanced columns in that order.
  const cameraPanels = dashboard.panels.filter((panel) => panel.type === 'cameras');
  const sidePanels = dashboard.panels.filter((panel) => panel.type === 'controls');
  const mainPanels = dashboard.panels.filter((panel) => panel.type !== 'cameras' && panel.type !== 'controls');

  const cameraLabels = Object.fromEntries(
    cameraPanels.flatMap((panel) =>
      panel.type === 'cameras' ? panel.cameras.map((camera) => [camera.name, camera.label ?? camera.name]) : [],
    ),
  );

  const renderPanel = (panel: Panel) => {
    if (panel.type === 'cameras') {
      return (
        <CamerasPanel
          key={panel.id}
          title={panel.title}
          cameras={panel.cameras}
          refreshSeconds={panel.refreshSeconds ?? 5}
          stillHeight={540}
          frigate={sources.frigate}
        />
      );
    }
    if (panel.type === 'controls') {
      return (
        <ControlsPanel
          key={panel.id}
          title={panel.title}
          refs={panel.entities}
          lights={panel.lights}
          sensors={panel.sensors}
          entities={entities}
        />
      );
    }
    if (panel.type === 'service') {
      switch (panel.service) {
        case 'uptimeKuma':
          return <UptimePanel key={panel.id} title={panel.title} result={sources.uptimeKuma} />;
        case 'jellyfin':
          return <MediaPanel key={panel.id} title={panel.title} result={sources.jellyfin} />;
        case 'immich':
          return <PhotosPanel key={panel.id} title={panel.title} result={sources.immich} />;
        case 'adguard':
          return <DnsPanel key={panel.id} title={panel.title} result={sources.adguard} kuma={sources.uptimeKuma} />;
        case 'llamaSwap':
          return (
            <InferencePanel
              key={panel.id}
              title={panel.title}
              result={sources.llamaSwap}
              chatUrl={panel.chat}
              dashboardUrl={panel.dashboard}
              langfuseUrl={panel.langfuse}
            />
          );
      }
    }
    if (panel.type === 'system') {
      return <SystemPanel key={panel.id} title={panel.title} metrics={panel.metrics} entities={entities} />;
    }
    if (panel.type === 'ups') {
      return <UpsPanel key={panel.id} title={panel.title} refs={panel.entities} entities={entities} />;
    }
    if (panel.type === 'mesh') {
      return <MeshPanel key={panel.id} title={panel.title} mesh={mesh} maxMessages={panel.maxMessages} />;
    }
    if (panel.type === 'monitoring') {
      return (
        <MonitoringPanel key={panel.id} title={panel.title} result={sources.monitoring} grafanaUrl={panel.grafanaUrl} />
      );
    }
    if (panel.type === 'adsb') {
      return (
        <AdsbPanel key={panel.id} title={panel.title} refreshSeconds={panel.refreshSeconds ?? 8} />
      );
    }
    if (panel.chart === 'disk') {
      return (
        <StoragePanel
          key={panel.id}
          title={panel.title}
          refs={panel.entities}
          entities={entities}
          frigate={sources.frigate}
          storage={sources.storage}
          diskHost={panel.diskHost}
          hosts={panel.hosts}
          cameraLabels={cameraLabels}
          detailsOpen={storageOpen}
          onDetailsOpenChange={setStorageOpen}
        />
      );
    }
    return <EntitiesPanel key={panel.id} title={panel.title} refs={panel.entities} entities={entities} />;
  };

  return (
    <main className="shell">
      <header className="topbar">
        <div className="topbar__brand">
          <h1>{dashboard.title}</h1>
          <div className="topbar__status">
            <span className={`pill pill--${stream}`}>
              <span className="pill__dot" aria-hidden="true" />
              {STREAM_LABEL[stream] ?? stream}
            </span>
            {dashboard.outdoor ? null : (
              <span className="topbar__meta">updated {formatRelative(snapshot.generatedAt)}</span>
            )}
          </div>
        </div>
        {dashboard.outdoor ? (
          <span className="topbar__meta topbar__meta--outdoor">
            {formatState(entities[dashboard.outdoor.temperature])} ·{' '}
            {formatState(entities[dashboard.outdoor.humidity])}
          </span>
        ) : null}
      </header>

      <OsUpdateBanner refs={dashboard.osUpdates} entities={entities} />

      {chatOpen ? (
        <AssistantModal
          title={dashboard.title}
          messages={chat.messages}
          busy={chat.busy}
          error={chat.error}
          mode={chat.mode}
          onModeChange={
            snapshot.hermes
              ? (mode) => {
                  hush();
                  chat.setMode(mode);
                }
              : null
          }
          onSend={(text) => {
            hush();
            void chat.send(text);
          }}
          onStop={() => {
            hush();
            chat.stop();
          }}
          onNewChat={() => {
            hush();
            chat.reset();
          }}
          onClose={() => {
            setChatOpen(false);
            hush();
          }}
        />
      ) : null}

      {dashboard.assistant ? (
        <MicFab
          disabled={chat.busy}
          raised={chatOpen}
          speaking={speaker.speaking}
          onPress={() => {
            // A new press talks over the old answer, and doubles as the
            // gesture iPhone Safari wants before it will play audio later.
            speaker.stop();
            speaker.unlock();
          }}
          onStopSpeaking={speaker.stop}
          onTap={() => setChatOpen(true)}
          onTranscript={(text) => {
            voiceTurnRef.current = true;
            void chat.send(text);
            setChatOpen(true);
          }}
        />
      ) : null}

      {cameraPanels.length > 0 ? <div className="hero">{cameraPanels.map(renderPanel)}</div> : null}

      {desktop ? (
        <Masonry
          columns={wide ? 3 : 2}
          pinned={
            <div className="layout__side">
              {sidePanels.map(renderPanel)}
              <ServicesPanel ha={ha} sources={sources} links={dashboard.links} />
            </div>
          }
          items={mainPanels.map((panel) => ({ key: panel.id, node: renderPanel(panel) }))}
        />
      ) : (
        <div className={mainPanels.length > 0 ? 'layout' : 'layout layout--single'}>
          <div className="layout__side">
            {sidePanels.map(renderPanel)}
            <ServicesPanel ha={ha} sources={sources} links={dashboard.links} />
          </div>
          {mainPanels.length > 0 ? <div className="layout__main">{mainPanels.map(renderPanel)}</div> : null}
        </div>
      )}

      {hostRestart ? <RestartFooter hostName="ladybird" /> : null}
    </main>
  );
}
