import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, Moon } from 'lucide-react';
import type { BackgroundSchedule } from '@briand/shared/background-jobs';
import type { MemoryDreamConfig, MemoryDreamMode } from '@briand/shared/memory';
import { backgroundApi } from '../background-client';
import { browserData } from '../enbox-client';
import { errorText } from '../shared/ui';

const DEFAULT_DREAM_CONFIG: MemoryDreamConfig = { enabled: true, intervalHours: 12, mode: 'auto' };

export function MemoryDreamingSection({
  connected,
  ownerDid,
  needsRenewal,
  tenantInactive,
}: {
  connected: boolean;
  ownerDid?: string;
  needsRenewal: boolean;
  tenantInactive: boolean;
}) {
  const [dreamConfig, setDreamConfig] = useState<MemoryDreamConfig>(() => ({ ...DEFAULT_DREAM_CONFIG }));
  const [dreamSchedule, setDreamSchedule] = useState<BackgroundSchedule | null>(null);
  const [dreamSaving, setDreamSaving] = useState(false);
  const [dreamRunning, setDreamRunning] = useState(false);
  const [dreamNotice, setDreamNotice] = useState('');
  const [dreamError, setDreamError] = useState('');

  const mountedRef = useRef(true);
  const ownerRef = useRef(ownerDid);
  ownerRef.current = ownerDid;
  const genRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      genRef.current++;
    };
  }, []);

  useEffect(() => {
    const gen = ++genRef.current;
    setDreamConfig({ ...DEFAULT_DREAM_CONFIG });
    setDreamSchedule(null);
    setDreamSaving(false);
    setDreamRunning(false);
    setDreamNotice('');
    setDreamError('');
    if (!connected || !ownerDid || needsRenewal || tenantInactive) return;
    let active = true;
    const expected = ownerDid;
    void backgroundApi<{ schedule: BackgroundSchedule | null; config: MemoryDreamConfig }>('/memory/dream')
      .then(res => {
        if (
          !active ||
          !mountedRef.current ||
          genRef.current !== gen ||
          ownerRef.current !== expected ||
          browserData.getSnapshot().did !== expected
        ) {
          return;
        }
        if (res.config) setDreamConfig(res.config);
        setDreamSchedule(res.schedule ?? null);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [connected, ownerDid, needsRenewal, tenantInactive]);

  async function saveDreamSettings(next: MemoryDreamConfig) {
    const expected = ownerDid;
    if (!expected || browserData.getSnapshot().did !== expected) return;
    const gen = ++genRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      genRef.current === gen &&
      ownerRef.current === expected &&
      browserData.getSnapshot().did === expected;
    setDreamConfig(next);
    setDreamSaving(true);
    setDreamNotice('');
    setDreamError('');
    try {
      const res = await backgroundApi<{ schedule: BackgroundSchedule; config: MemoryDreamConfig }>(
        '/memory/dream/schedule',
        {
          method: 'PUT',
          body: JSON.stringify(next),
        },
      );
      if (!isCurrent()) return;
      setDreamConfig(res.config);
      setDreamSchedule(res.schedule);
      setDreamNotice(
        res.config.enabled
          ? `Memory consolidation scheduled every ${res.config.intervalHours}h.`
          : 'Automatic memory consolidation paused.',
      );
    } catch (error) {
      if (isCurrent()) setDreamError(errorText(error));
    } finally {
      if (mountedRef.current && ownerRef.current === expected && genRef.current === gen) {
        setDreamSaving(false);
      }
    }
  }

  async function runDreamNow() {
    const expected = ownerDid;
    if (!expected || browserData.getSnapshot().did !== expected) return;
    const isSameOwner = () =>
      mountedRef.current && ownerRef.current === expected && browserData.getSnapshot().did === expected;
    setDreamRunning(true);
    setDreamNotice('');
    setDreamError('');
    try {
      await backgroundApi('/memory/dream/run', {
        method: 'POST',
        body: JSON.stringify({ requestId: `settings-${Date.now()}`, mode: dreamConfig.mode }),
      });
      if (!isSameOwner()) return;
      setDreamNotice('Memory consolidation started. Check Your memory → Dream journal for the summary.');
    } catch (error) {
      if (isSameOwner()) setDreamError(errorText(error));
    } finally {
      if (mountedRef.current && ownerRef.current === expected) {
        setDreamRunning(false);
      }
    }
  }

  return (
    <div className="settings-section settings-section-grid" data-testid="settings-memory-dreaming">
      <div className="settings-section-label">
        <h2>
          <Moon size={17} /> Memory Dreaming
        </h2>
        <p>
          Periodically reconciles conversations, memories, and authorized records to deduplicate, archive expired facts,
          and sharpen recall — skipped automatically at zero cost when idle.
        </p>
      </div>
      <div className="settings-body">
        <label className="settings-toggle-row">
          <input
            type="checkbox"
            checked={dreamConfig.enabled}
            disabled={dreamSaving}
            onChange={event => void saveDreamSettings({ ...dreamConfig, enabled: event.target.checked })}
          />
          <span>Enable periodic memory consolidation</span>
        </label>
        <div className="dream-settings-grid">
          <label className="field">
            <span>Cadence</span>
            <select
              value={String(dreamConfig.intervalHours)}
              disabled={dreamSaving || !dreamConfig.enabled}
              onChange={event => void saveDreamSettings({ ...dreamConfig, intervalHours: Number(event.target.value) })}
            >
              <option value="6">Every 6 hours</option>
              <option value="12">Every 12 hours (Default)</option>
              <option value="24">Every 24 hours</option>
              <option value="168">Weekly</option>
            </select>
          </label>
          <label className="field">
            <span>Update policy</span>
            <select
              value={dreamConfig.mode}
              disabled={dreamSaving}
              onChange={event =>
                void saveDreamSettings({ ...dreamConfig, mode: event.target.value as MemoryDreamMode })
              }
            >
              <option value="auto">Auto-apply safe updates (with Undo)</option>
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
            {dreamRunning ? <LoaderCircle size={14} className="spin" /> : <Moon size={14} />} Run consolidation now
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
