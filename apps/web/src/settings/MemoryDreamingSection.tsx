import { useCallback, useEffect, useState } from 'react';
import { LoaderCircle, Moon } from 'lucide-react';
import type { BackgroundSchedule } from '@briand/shared/background-jobs';
import type { MemoryDreamConfig, MemoryDreamMode } from '@briand/shared/memory';
import {
  backgroundApi,
  isConfidentialWorkspaceStopped,
  subscribeWorkspaceReady,
  WORKSPACE_STOPPED_MESSAGE,
} from '../background-client';
import { useKeyLockerLiveStatus } from '../confidential/KeyLockerSettingsSection';
import { browserData } from '../enbox';
import { errorText } from '../shared/ui';

const DEFAULT_DREAM_CONFIG: MemoryDreamConfig = { enabled: true, intervalHours: 12, mode: 'auto' };

export function MemoryDreamingSection({
  connected,
  ownerDid,
  needsRenewal,
  tenantInactive,
  keyLockerReady,
}: {
  connected: boolean;
  ownerDid?: string;
  needsRenewal: boolean;
  tenantInactive: boolean;
  keyLockerReady?: boolean;
}) {
  const [dreamConfig, setDreamConfig] = useState<MemoryDreamConfig>(() => ({ ...DEFAULT_DREAM_CONFIG }));
  const [dreamSchedule, setDreamSchedule] = useState<BackgroundSchedule | null>(null);
  const [dreamLoaded, setDreamLoaded] = useState(false);
  const [workspaceStopped, setWorkspaceStopped] = useState(() =>
    Boolean(connected && ownerDid && !needsRenewal && !tenantInactive && isConfidentialWorkspaceStopped(ownerDid)),
  );
  const [dreamSaving, setDreamSaving] = useState(false);
  const [dreamRunning, setDreamRunning] = useState(false);
  const [dreamNotice, setDreamNotice] = useState('');
  const [dreamError, setDreamError] = useState('');
  const { optOut: keyLockerOptOut, needsReenroll: keyLockerNeedsReenroll } = useKeyLockerLiveStatus(
    ownerDid,
    keyLockerReady,
  );

  const load = useCallback(async () => {
    if (!connected || !ownerDid || needsRenewal || tenantInactive) return;
    if (isConfidentialWorkspaceStopped(ownerDid)) {
      if (browserData.getSnapshot().did === ownerDid) {
        setWorkspaceStopped(true);
      }
      return;
    }
    try {
      const res = await backgroundApi<{ schedule: BackgroundSchedule | null; config: MemoryDreamConfig }>(
        '/memory/dream',
      );
      if (browserData.getSnapshot().did !== ownerDid) return;
      if (res.config) setDreamConfig(res.config);
      setDreamSchedule(res.schedule ?? null);
      setDreamLoaded(true);
      setWorkspaceStopped(false);
      setDreamError('');
    } catch {
      if (browserData.getSnapshot().did === ownerDid && isConfidentialWorkspaceStopped(ownerDid)) {
        setWorkspaceStopped(true);
      }
    }
  }, [connected, ownerDid, needsRenewal, tenantInactive]);

  useEffect(() => {
    setDreamLoaded(false);
    setWorkspaceStopped(false);
    if (!connected || !ownerDid || needsRenewal || tenantInactive) return;
    let active = true;
    void load();
    const unwatchBg = subscribeWorkspaceReady(ownerDid, () => {
      if (active) void load();
    });
    return () => {
      active = false;
      unwatchBg();
    };
  }, [connected, ownerDid, needsRenewal, tenantInactive, load]);

  async function saveDreamSettings(next: MemoryDreamConfig) {
    if (!ownerDid || browserData.getSnapshot().did !== ownerDid) return;
    setDreamConfig(next);
    setDreamSaving(true);
    setDreamNotice('');
    setDreamError('');
    try {
      const res = await backgroundApi<{ schedule: BackgroundSchedule; config: MemoryDreamConfig }>(
        '/memory/dream/schedule',
        { method: 'PUT', body: JSON.stringify(next) },
      );
      if (browserData.getSnapshot().did !== ownerDid) return;
      setDreamConfig(res.config);
      setDreamSchedule(res.schedule);
      setDreamLoaded(true);
      setWorkspaceStopped(false);
      setDreamNotice(
        res.config.enabled
          ? `Memory cleanup scheduled every ${res.config.intervalHours}h.`
          : 'Automatic memory cleanup paused.',
      );
    } catch (error) {
      if (browserData.getSnapshot().did === ownerDid) setDreamError(errorText(error));
    } finally {
      setDreamSaving(false);
    }
  }

  async function runDreamNow() {
    if (!ownerDid || browserData.getSnapshot().did !== ownerDid) return;
    setDreamRunning(true);
    setDreamNotice('');
    setDreamError('');
    try {
      await backgroundApi('/memory/dream/run', {
        method: 'POST',
        body: JSON.stringify({ requestId: `settings-${Date.now()}`, mode: dreamConfig.mode }),
      });
      if (browserData.getSnapshot().did !== ownerDid) return;
      setDreamNotice('Memory cleanup started. See Cleanup history in Memory for the results.');
    } catch (error) {
      if (browserData.getSnapshot().did === ownerDid) setDreamError(errorText(error));
    } finally {
      setDreamRunning(false);
    }
  }

  return (
    <div className="settings-section settings-section-grid" data-testid="settings-memory-dreaming">
      <div className="settings-section-label">
        <h2>
          <Moon size={17} /> Memory cleanup
        </h2>
        <p>
          Briand checks memories against records you approve, combines duplicates, and archives outdated facts. Idle
          checks are free.
        </p>
      </div>
      <div className="settings-body">
        {keyLockerOptOut ? (
          <p className="inline-warning" role="status" data-testid="dream-key-locker-paused">
            Key Locker storage is turned off. Overnight Memory cleanup pauses while all tabs are closed.
          </p>
        ) : keyLockerNeedsReenroll ? (
          <p className="inline-warning" role="status" data-testid="dream-key-locker-reset">
            Background wakes were turned off (Key Locker restarted or your permission expired). Re-enable background
            wakes in Settings to resume overnight Memory cleanup.
          </p>
        ) : null}
        {workspaceStopped && !dreamLoaded && (
          <p className="inline-warning" role="status" data-testid="dream-workspace-stopped">
            {WORKSPACE_STOPPED_MESSAGE}
          </p>
        )}
        <label className="settings-toggle-row">
          <input
            type="checkbox"
            checked={dreamConfig.enabled}
            disabled={dreamSaving || (workspaceStopped && !dreamLoaded)}
            onChange={event => void saveDreamSettings({ ...dreamConfig, enabled: event.target.checked })}
          />
          <span>Clean up memories automatically</span>
        </label>
        <div className="dream-settings-grid">
          <label className="field">
            <span>How often</span>
            <select
              value={String(dreamConfig.intervalHours)}
              disabled={dreamSaving || !dreamConfig.enabled || (workspaceStopped && !dreamLoaded)}
              onChange={event => void saveDreamSettings({ ...dreamConfig, intervalHours: Number(event.target.value) })}
            >
              <option value="6">Every 6 hours</option>
              <option value="12">Every 12 hours (Default)</option>
              <option value="24">Every 24 hours</option>
              <option value="168">Weekly</option>
            </select>
          </label>
          <label className="field">
            <span>How to handle changes</span>
            <select
              value={dreamConfig.mode}
              disabled={dreamSaving || (workspaceStopped && !dreamLoaded)}
              onChange={event =>
                void saveDreamSettings({ ...dreamConfig, mode: event.target.value as MemoryDreamMode })
              }
            >
              <option value="auto">Apply safe changes automatically (can undo)</option>
              <option value="review">Review everything first</option>
            </select>
          </label>
        </div>
        {dreamSchedule?.enabled && (
          <p className="field-hint">Next scheduled run: {new Date(dreamSchedule.nextRunAt).toLocaleString()}</p>
        )}
        <div className="settings-buttons">
          <button
            type="button"
            className="button secondary"
            disabled={dreamRunning || dreamSaving}
            onClick={() => void runDreamNow()}
          >
            {dreamRunning ? <LoaderCircle size={14} className="spin" /> : <Moon size={14} />} Clean up now
          </button>
        </div>
        {dreamNotice && (
          <p className="inline-notice" role="status">
            {dreamNotice}
          </p>
        )}
        {dreamError && (
          <p className="inline-error" role="alert">
            {dreamError}
          </p>
        )}
      </div>
    </div>
  );
}
