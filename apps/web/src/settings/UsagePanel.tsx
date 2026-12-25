import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDownToLine, LoaderCircle, RefreshCw } from 'lucide-react';
import type { UsageMetric, UsageResponse } from '../api';
import { gatewayApi } from '../approval-service';
import { browserData } from '../enbox';
import { downloadBlob } from '../shared/browser-utils';
import { errorText } from '../shared/ui';
const day = 86400000;
const integer = (value: string | null) => {
  if (value === null) return 'Not reported';
  try {
    return BigInt(value).toLocaleString();
  } catch {
    return 'Not reported';
  }
};
function Metric({ label, value }: { label: string; value: UsageMetric }) {
  return (
    <div className="usage-metric">
      <dt>{label}</dt>
      <dd>{integer(value.total)}</dd>
      {value.unknownAttempts > 0 && (
        <small>
          {value.unknownAttempts} {value.unknownAttempts === 1 ? 'call has' : 'calls have'} no report
        </small>
      )}
    </div>
  );
}
/** Account selection comes from the connected wallet, never a query parameter. */
export default function UsagePanel({ ownerDid }: { ownerDid: string }) {
  const today = new Date().toISOString().slice(0, 10);
  const [from, setFrom] = useState(() => new Date(Date.now() - 29 * day).toISOString().slice(0, 10));
  const [to, setTo] = useState(today);
  const [data, setData] = useState<UsageResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  const applied = useRef<{ from: string; to: string } | undefined>(undefined);
  async function load(append = false) {
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    const current = () => !abort.signal.aborted && browserData.getSnapshot().did === ownerDid;
    setLoading(true);
    setError('');
    try {
      let range = append ? applied.current : undefined;
      if (!range) {
        const start = Date.parse(from + 'T00:00:00Z'),
          end = Date.parse(to + 'T00:00:00Z') + day;
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 366 * day)
          throw new Error('Choose a date range of up to 366 days.');
        range = { from: new Date(start).toISOString(), to: new Date(end).toISOString() };
      }
      const query = new URLSearchParams({
        ...range,
        limit: '50',
        ...(append && data?.nextCursor ? { cursor: data.nextCursor } : {}),
      });
      const response = await gatewayApi<UsageResponse>(
        '/usage?' + query,
        { signal: abort.signal },
        { expectedOwner: ownerDid, requireConnectedPhase: false },
      );
      if (!current()) return;
      if (
        response.accountId !== ownerDid ||
        response.trackingOnly !== true ||
        !Array.isArray(response.entries) ||
        response.entries.some(entry => entry.accountId !== ownerDid)
      )
        throw new Error('The usage report does not match the connected account.');
      applied.current = range;
      setData(previous =>
        append && previous && previous.accountId === ownerDid
          ? {
              ...response,
              entries: [
                ...previous.entries,
                ...response.entries.filter(entry => !previous.entries.some(existing => existing.id === entry.id)),
              ],
            }
          : response,
      );
    } catch (problem) {
      if (current()) setError(errorText(problem));
    } finally {
      if (current()) setLoading(false);
    }
  }
  useEffect(() => {
    void load();
    return () => controller.current?.abort();
  }, [ownerDid]);
  function submit(event: FormEvent) {
    event.preventDefault();
    void load();
  }
  function download() {
    if (!data || ownerDid !== data.accountId) return;
    downloadBlob(
      new Blob([JSON.stringify({ ...data, exportScope: 'Loaded entries only' }, null, 2)], {
        type: 'application/json',
      }),
      'briand-usage-' + today + '.json',
    );
  }
  const summary = data?.summary;
  return (
    <section className="usage-panel" aria-label="AI activity">
      <div className="usage-heading">
        <div>
          <h2>AI activity</h2>
          <p>See how much text Briand reads and writes. Usage is measured in small pieces of text called tokens.</p>
        </div>
      </div>
      <form className="usage-filters" onSubmit={submit}>
        <label>
          From (UTC)
          <input type="date" value={from} onChange={event => setFrom(event.target.value)} />
        </label>
        <label>
          Through (UTC)
          <input type="date" value={to} onChange={event => setTo(event.target.value)} />
        </label>
        <button className="button secondary" disabled={loading}>
          {loading ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />}Refresh usage
        </button>
      </form>
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      {loading && !data && (
        <p className="usage-loading" role="status">
          <LoaderCircle size={16} className="spin" /> Loading usage…
        </p>
      )}
      {summary && (
        <>
          <dl className="usage-metrics">
            <Metric label="Input tokens" value={summary.inputTokens} />
            <Metric label="Output tokens" value={summary.outputTokens} />
          </dl>
          <p className="usage-note">
            Input includes your messages and conversation history. Output includes replies. Missing usage is shown as
            unknown.
          </p>
          <div className="usage-table-wrap">
            <table>
              <caption>Answer usage by model</caption>
              <thead>
                <tr>
                  <th scope="col">Model</th>
                  <th scope="col">Input tokens</th>
                  <th scope="col">Output tokens</th>
                </tr>
              </thead>
              <tbody>
                {summary.byModel.map(model => (
                  <tr key={model.actualModel || 'unknown'}>
                    <th scope="row">{model.actualModel || 'Not reported'}</th>
                    <td>{integer(model.inputTokens.total)}</td>
                    <td>{integer(model.outputTokens.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="usage-history-heading">
            <h3>Answer calls</h3>
            <button className="text-button" disabled={!data?.entries.length} onClick={download}>
              <ArrowDownToLine size={14} />
              Download loaded JSON
            </button>
          </div>
          {!data?.entries.length && <p className="usage-empty">No answer usage recorded in this date range.</p>}
          {data?.entries.map(entry => (
            <div className="usage-entry" key={entry.id}>
              <strong>{entry.actualModel || entry.requestedModel}</strong>
              <time dateTime={entry.startedAt}>
                {' '}
                · {new Date(entry.startedAt).toLocaleString(undefined, { timeZone: 'UTC' })} UTC
              </time>
              <p>
                Input: {entry.inputTokens === null ? 'Not reported' : entry.inputTokens.toLocaleString()} · Output:{' '}
                {entry.outputTokens === null ? 'Not reported' : entry.outputTokens.toLocaleString()}
              </p>
            </div>
          ))}
          {data?.nextCursor && (
            <button className="button secondary usage-more" disabled={loading} onClick={() => void load(true)}>
              {loading && <LoaderCircle size={14} className="spin" />}Load more calls
            </button>
          )}
        </>
      )}
    </section>
  );
}
