import { useEffect, useRef, useState } from 'react';
import { Check, FileUp, LoaderCircle } from 'lucide-react';
import {
  importExternalConversationsBatch,
  parseConversationArchiveFile,
  type ExternalConversationInput,
} from '../conversation-importer';
import { browserData } from '../enbox-client';
import { errorText } from '../shared/ui';

/** Imports a ChatGPT or Claude data export. The file is parsed entirely in this browser. */
export default function ConversationImport({ ownerDid }: { ownerDid?: string }) {
  const [conversations, setConversations] = useState<ExternalConversationInput[]>([]);
  const [fileName, setFileName] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  const messageCount = conversations.reduce((sum, item) => sum + item.messages.length, 0);

  const mountedRef = useRef(true);
  const ownerRef = useRef(ownerDid);
  ownerRef.current = ownerDid;
  const opGenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      opGenRef.current++;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  useEffect(() => {
    opGenRef.current++;
    abortRef.current?.abort();
    abortRef.current = null;
    setConversations([]);
    setFileName('');
    setBusy(false);
    setProgress('');
    setResult('');
    setError('');
  }, [ownerDid]);

  async function choose(file: File | undefined) {
    if (!file) return;
    const expected = ownerDid ?? browserData.getSnapshot().did;
    const gen = ++opGenRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      opGenRef.current === gen &&
      (!ownerRef.current || ownerRef.current === expected) &&
      (!expected || browserData.getSnapshot().did === expected);
    setFileName(file.name);
    setError('');
    setResult('');
    setBusy(true);
    setProgress('Reading the export in your browser…');
    try {
      const parsed = await parseConversationArchiveFile(file);
      if (!isCurrent()) return;
      setConversations(parsed);
      if (!parsed.length) setError('No conversations with messages were found in that file.');
    } catch (problem) {
      if (!isCurrent()) return;
      setConversations([]);
      setError(errorText(problem));
    } finally {
      if (isCurrent()) {
        setBusy(false);
        setProgress('');
      }
    }
  }

  async function runImport() {
    if (!conversations.length || busy) return;
    const expected = ownerDid ?? browserData.getSnapshot().did;
    if (!expected || browserData.getSnapshot().did !== expected) {
      setError('Connect your Enbox wallet before importing conversations.');
      return;
    }
    const gen = ++opGenRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const isCurrent = () =>
      mountedRef.current &&
      !controller.signal.aborted &&
      opGenRef.current === gen &&
      (!ownerRef.current || ownerRef.current === expected) &&
      browserData.getSnapshot().did === expected;
    setBusy(true);
    setError('');
    setResult('');
    try {
      const res = await importExternalConversationsBatch(
        conversations,
        (done, total, title) => {
          if (isCurrent()) setProgress(`Importing ${done} of ${total}: ${title.slice(0, 40)}…`);
        },
        { signal: controller.signal, expectedOwner: expected },
      );
      if (!isCurrent() || res.aborted) return;
      const updated = res.updatedConversations > 0 ? ` (${res.updatedConversations} updated)` : '';
      setResult(
        `Imported ${res.importedConversations} conversation${res.importedConversations === 1 ? '' : 's'}${updated} with ${res.addedMessages} message${res.addedMessages === 1 ? '' : 's'}. They are now in your chat list.`,
      );
      setConversations([]);
    } catch (problem) {
      if (isCurrent()) setError(errorText(problem));
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (mountedRef.current && opGenRef.current === gen) {
        setBusy(false);
        setProgress('');
      }
    }
  }

  return (
    <div>
      <ol className="steps">
        <li>
          Export your data from <strong>ChatGPT</strong> (Settings → Data controls → Export) or <strong>Claude</strong>{' '}
          (Settings → Privacy → Export data).
        </li>
        <li>
          Choose the <code>.zip</code> or <code>conversations.json</code> file you receive.
        </li>
      </ol>
      <p className="field-hint">
        Parsed locally in your browser and saved to your Enbox Node. You can search and continue any chat here.
      </p>
      <div className="card-actions">
        <label className={`button secondary file-button ${busy ? 'disabled' : ''}`}>
          <FileUp size={15} />
          <span>{fileName ? `Selected: ${fileName}` : 'Choose export file'}</span>
          <input
            type="file"
            accept=".zip,.json,application/zip,application/json"
            disabled={busy}
            onChange={event => {
              void choose(event.target.files?.[0]);
              event.target.value = '';
            }}
          />
        </label>
        {conversations.length > 0 && (
          <button type="button" className="button primary" disabled={busy} onClick={() => void runImport()}>
            {busy ? <LoaderCircle size={15} className="spin" /> : <Check size={15} />}
            Import {conversations.length} conversation{conversations.length === 1 ? '' : 's'} ({messageCount} messages)
          </button>
        )}
      </div>
      {progress && (
        <p className="inline-notice" role="status">
          {progress}
        </p>
      )}
      {result && (
        <p className="inline-notice" role="status">
          {result}
        </p>
      )}
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
