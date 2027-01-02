import { useState } from 'react';
import { LoaderCircle, PauseCircle, Server } from 'lucide-react';
import { browserBackground } from '../background-client';
import { errorText } from '../shared/ui';

export function WorkspaceSection({ onStopped }: { onStopped(): void }) {
  const [stopping, setStopping] = useState(false);
  const [stopMessage, setStopMessage] = useState('');
  const [stopError, setStopError] = useState('');

  async function stopBackground() {
    setStopping(true);
    setStopMessage('');
    setStopError('');
    try {
      await browserBackground.disable();
      setStopMessage('Background work is stopped. It starts again the next time you send a request or reload.');
      onStopped();
    } catch (error) {
      setStopError(errorText(error));
    } finally {
      setStopping(false);
    }
  }

  return (
    <div className="settings-section settings-section-grid">
      <div className="settings-section-label">
        <h2>
          <Server size={17} /> Briand Workspace
        </h2>
        <p>Briand runs your private Intel TDX workspace on demand and can finish tasks while this tab is closed.</p>
      </div>
      <div className="settings-body">
        <p>Stopping cancels active jobs and shuts down your private workspace until your next request.</p>
        <button className="button secondary" disabled={stopping} onClick={() => void stopBackground()}>
          {stopping ? <LoaderCircle size={14} className="spin" /> : <PauseCircle size={14} />} Stop background work
        </button>
        {stopMessage && (
          <p className="inline-notice" role="status">
            {stopMessage}
          </p>
        )}
        {stopError && (
          <p className="inline-error" role="alert">
            {stopError}
          </p>
        )}
      </div>
    </div>
  );
}
