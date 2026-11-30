import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Check, LoaderCircle, Pencil } from 'lucide-react';
import type { CaptureReview } from '@briand/shared/workspace-protocol';
import type { ModuleAccess, ProtocolDetail } from '@briand/shared/record-schema';
import { backgroundApi, browserBackground, useBackgroundConnection } from './background-client';
import { retrySignInNow } from './inference-auth';
import { browserProtocols } from './enbox-client';
import { findDirectoryBundle } from './browser-protocols';
import { watchChanges } from './change-stream';
import type { JsonSchema } from './SchemaFields';
import { RecordEditor } from './RecordEditor';
import { plural, recordFacts, recordTitle, typeLabel } from '@briand/shared/record-display';
import './records.css';
import { InitialTile, errorText } from './ui';
import { withApprovalReason } from './wallet-approval';

export type PendingReview = CaptureReview & { id: string };

/** Reviews still waiting for the owner, kept current by the change stream (which usually carries the list). */
export function useReviews(owner: string | undefined, connected: boolean) {
  const connection = useBackgroundConnection();
  const [state, setState] = useState<{ owner?: string; reviews: PendingReview[]; error: string; loaded: boolean }>({
    reviews: [],
    error: '',
    loaded: false,
  });
  const refresh = useCallback(async () => {
    if (!connected || !owner) {
      setState({ owner, reviews: [], error: '', loaded: false });
      return;
    }
    try {
      const result = await backgroundApi<{ reviews: PendingReview[] }>('/reviews');
      setState({
        owner,
        reviews: result.reviews.filter(review => review.status === 'pending' || review.status === 'approved'),
        error: '',
        loaded: true,
      });
    } catch (problem) {
      setState(previous => ({
        owner,
        reviews: previous.owner === owner ? previous.reviews : [],
        error: errorText(problem),
        loaded: true,
      }));
    }
  }, [connected, owner]);
  useEffect(() => {
    void refresh();
    return connected && owner ? watchChanges(owner, 'reviews', detail => {
      if (detail?.reviews) {
        setState({
          owner,
          reviews: (detail.reviews as PendingReview[]).filter(review => review.status === 'pending' || review.status === 'approved'),
          error: '',
          loaded: true,
        });
      } else {
        void refresh();
      }
    }) : undefined;
  }, [refresh, connected, owner, connection.phase]);
  const active = Boolean(connected && owner && state.owner === owner);
  return {
    reviews: active ? state.reviews : [],
    error: active ? state.error : '',
    loading: Boolean(connected && owner && (!active || !state.loaded)),
    refresh,
  };
}

/** Groups reviews by the request (job) that produced them, newest request first. */
export function reviewRequests(reviews: readonly PendingReview[]): PendingReview[][] {
  const byJob = new Map<string, PendingReview[]>();
  for (const review of reviews) byJob.set(review.jobId, [...(byJob.get(review.jobId) ?? []), review]);
  return [...byJob.values()].sort((a, b) => b[0].createdAt.localeCompare(a[0].createdAt));
}

/** Turns the capture service's reasons into one or two sentences a person can act on. */
function explanation(reviews: readonly PendingReview[], label?: string): string {
  const said = new Set<string>();
  for (const { reason } of reviews) {
    if (/Confirm before removing/i.test(reason)) said.add('Briand always asks before deleting records from your Enbox Node.');
    else if (/changed while deleting/i.test(reason)) said.add('A record changed while deleting. Confirm again before removing it.');
    else if (/sensitive/i.test(reason)) said.add(`${label ?? 'These collections'} can hold sensitive details, so Briand checks with you first.`);
    else if (/Automatic saving is not enabled/i.test(reason)) said.add('Briand asks before saving to this collection.');
    if (/interpretation needs confirmation/i.test(reason)) said.add('Check that Briand understood you correctly.');
    if (/schema|Correct the/i.test(reason)) said.add('Some details need fixing before they can be saved.');
    if (/Several records match/i.test(reason)) said.add('Choose which existing record to update.');
    if (/wallet access/i.test(reason)) said.add(`Saving also lets Briand use ${label ?? 'these collections'} in your Enbox Node.`);
    if (/changed while saving/i.test(reason)) said.add('A record changed while saving. Check it again.');
  }
  return said.size ? [...said].join(' ') : reviews[0]?.reason ?? '';
}

interface Draft { selected: boolean; data: Record<string, unknown>; recordId?: string; editing: boolean; allFields: boolean }

/**
 * Decisions on their way to the wallet, shared by every card showing the same request. The chat and the
 * Inbox can both show it, and a card can be remounted while its save is still running; either way the
 * request stays locked until the save settles, so it cannot be edited or sent a second time.
 */
type Verdict = 'approved' | 'dismissed';
const inFlight = new Map<string, Verdict>();
/** Decisions the server accepted. The copy in hand (told apart by updatedAt) is out of date until the list catches up. */
const accepted = new Map<string, { updatedAt: string; verdict: Verdict }>();
/**
 * Why the last save of a review did not go through. Kept here, not in the card: when some records of a request
 * are saved and others fail, the request runs again and the card is replaced by a new one, which must still say
 * what went wrong with the rest instead of looking as if nothing had been pressed.
 */
const failed = new Map<string, string>();
const watchers = new Set<() => void>();
let revision = 0;
function changed() { revision++; for (const watcher of watchers) watcher(); }
const watch = (watcher: () => void) => { watchers.add(watcher); return () => { watchers.delete(watcher); }; };
/** Where a review stands for the person looking at it: still theirs to decide, or already decided. */
function standing(review: PendingReview): 'pending' | Verdict {
  if (review.status !== 'pending') return review.status === 'dismissed' ? 'dismissed' : 'approved';
  const decision = accepted.get(review.reviewId);
  return decision && decision.updatedAt === review.updatedAt ? decision.verdict : 'pending';
}

/**
 * One save request: every record it would write, approved or dismissed together.
 * Shown inline in the chat that asked for it and in the Inbox.
 */
export function ReviewRequest({ reviews, onDecided, inChat = false }: { reviews: PendingReview[]; onDecided(): void; inChat?: boolean }) {
  const [modules, setModules] = useState<Record<string, ProtocolDetail>>({});
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [automatic, setAutomatic] = useState(false);
  useSyncExternalStore(watch, () => revision);
  const error = reviews.map(review => failed.get(review.reviewId)).find(Boolean) ?? '';
  // What is being done to this request right now, by this card or another one showing it.
  const flying = reviews.map(review => inFlight.get(review.reviewId)).filter(Boolean);
  const acting = flying.includes('approved') ? 'approved' : flying[0];
  const busy = !!acting;
  const moduleUris = useMemo(() => [...new Set(reviews.map(review => review.candidate.module))], [reviews]);

  useEffect(() => {
    let active = true;
    // Schemas make the editor precise; without one the card still shows and saves the record as captured.
    void Promise.all(moduleUris.map(async uri => [uri, await browserProtocols.describe(uri).catch(() => undefined)] as const))
      .then(entries => { if (active) setModules(Object.fromEntries(entries.filter((entry): entry is [string, ProtocolDetail] => !!entry[1]))); });
    return () => { active = false; };
  }, [moduleUris.join(' ')]);
  // A newer copy of a review replaces what was remembered about the old one.
  useEffect(() => { for (const review of reviews) if (accepted.has(review.reviewId) && accepted.get(review.reviewId)!.updatedAt !== review.updatedAt) accepted.delete(review.reviewId); }, [reviews]);
  // New reviews join the request selected; edits to existing ones are kept.
  useEffect(() => setDrafts(previous => Object.fromEntries(reviews.map(review => [review.reviewId, previous[review.reviewId] ??
    { selected: true, data: structuredClone(review.candidate.data), recordId: review.candidate.recordId, editing: /schema|Correct the/i.test(review.reason), allFields: false }]))),
  [reviews]);

  const update = (id: string, change: Partial<Draft>) => setDrafts(previous => ({ ...previous, [id]: { ...previous[id], ...change } }));
  const schemaFor = (review: PendingReview): JsonSchema =>
    modules[review.candidate.module]?.paths.find(path => path.path === review.candidate.path)?.schema ?? { type: 'object', additionalProperties: true };
  const first = reviews[0];
  const allDelete = reviews.every(review => review.candidate.operation === 'delete');
  const hasDelete = reviews.some(review => review.candidate.operation === 'delete');
  const allUpdate = !hasDelete && reviews.every(review => review.candidate.operation === 'update');
  const mixedOps = !allDelete && !allUpdate && reviews.some(review => review.candidate.operation === 'delete' || review.candidate.operation === 'update');
  const moduleLabel = modules[first.candidate.module]?.label ?? findDirectoryBundle(first.candidate.module)?.label ?? 'this collection';
  const singleModule = moduleUris.length === 1;
  const kind = typeLabel(first.candidate.path).toLowerCase();
  const sameKind = reviews.every(review => review.candidate.path === first.candidate.path);
  const labelOf = (module: string) => modules[module]?.label ?? findDirectoryBundle(module)?.label ?? 'a collection';
  // A turn that saves to several collections reads as what it holds: "Save 2 bills and a budget".
  const kinds = [...new Set(reviews.map(review => review.candidate.path))].map(path => {
    const count = reviews.filter(review => review.candidate.path === path).length, name = typeLabel(path).toLowerCase();
    return count === 1 ? `${/^[aeiou]/.test(name) ? 'an' : 'a'} ${name}` : `${count} ${plural(name)}`;
  });
  const verb = allDelete ? 'Delete' : allUpdate ? 'Update' : 'Save';
  const prep = allDelete ? 'from' : allUpdate ? 'in' : 'to';
  const heading = !singleModule ? `${verb} ${kinds.slice(0, -1).join(', ')}${kinds.length > 1 ? ' and ' : ''}${kinds.at(-1)}`
    : reviews.length === 1 ? `${verb} this ${kind} ${prep} ${moduleLabel}`
    : `${verb} ${reviews.length} ${sameKind ? plural(kind) : 'records'} ${prep} ${moduleLabel}`;
  const undecided = reviews.filter(review => standing(review) === 'pending');
  const saving = !undecided.length;
  // Sensitive collections and deletes are always reviewed, so offering automatic saving would be a false promise.
  const canAutomate = singleModule && !hasDelete && !reviews.some(review => /sensitive/i.test(review.reason));
  const chosen = undecided.filter(review => drafts[review.reviewId]?.selected);
  const needsChoice = chosen.some(review => review.recordChoices?.length && !drafts[review.reviewId]?.recordId);

  async function decide(approve: boolean) {
    if (busy || !undecided.length) return;
    const deciding = undecided, approving = approve ? chosen : [];
    for (const review of deciding) inFlight.set(review.reviewId, approving.includes(review) ? 'approved' : 'dismissed');
    for (const review of deciding) failed.delete(review.reviewId);
    changed();
    retrySignInNow();
    try {
      const touched = [...new Set(approving.map(review => review.candidate.module))];
      const accessMap: Record<string, ModuleAccess> = {};
      for (const review of approving) {
        const mod = review.candidate.module;
        if (review.candidate.operation === 'delete') accessMap[mod] = 'delete';
        else if (accessMap[mod] !== 'delete') accessMap[mod] = 'write';
      }
      if (touched.length) await withApprovalReason({ purpose: heading + '.' }, () => browserBackground.authorize(touched, true, accessMap));
      if (approve && automatic && canAutomate) {
        await backgroundApi('/policies', { method: 'POST', body: JSON.stringify({ module: first.candidate.module, mode: 'automatic', requestId: crypto.randomUUID() }) });
      }
      const decisions = deciding.map(review => {
        const draft = drafts[review.reviewId];
        if (!approving.includes(review)) return { reviewId: review.reviewId, verdict: 'dismissed' };
        return review.candidate.operation === 'delete'
          ? { reviewId: review.reviewId, verdict: 'approved', ...(draft.recordId ? { recordId: draft.recordId } : {}) }
          : { reviewId: review.reviewId, verdict: 'approved', data: draft.data, ...(draft.recordId ? { recordId: draft.recordId } : {}) };
      });
      await backgroundApi('/reviews', { method: 'POST', body: JSON.stringify({ decisions, requestId: crypto.randomUUID() }) });
      for (const review of deciding) accepted.set(review.reviewId, { updatedAt: review.updatedAt, verdict: inFlight.get(review.reviewId)! });
      onDecided();
    } catch (problem) { for (const review of deciding) failed.set(review.reviewId, errorText(problem)); }
    finally { for (const review of deciding) inFlight.delete(review.reviewId); changed(); }
  }

  const excerpt = first.candidate.evidence.excerpt;
  const activeProgressText = allDelete ? 'Deleting from your Enbox Node…' : allUpdate ? 'Updating in your Enbox Node…' : 'Saving to your Enbox Node…';
  const approveBusyLabel = allDelete ? 'Deleting…' : allUpdate ? 'Updating…' : 'Saving…';
  const approveIdleLabel = chosen.length === reviews.length
    ? (reviews.length === 1 ? verb : `${verb} all ${reviews.length}`)
    : `${verb} ${chosen.length} selected`;
  return <article className="review-request" aria-label={heading}>
    <header className="review-request-head">
      <InitialTile label={singleModule ? moduleLabel : 'Records'} hueKey={first.candidate.module}/>
      <div>
        <h3>{heading}</h3>
        <p role={busy || saving ? 'status' : undefined}>{busy ? (acting === 'approved' ? activeProgressText : 'Dismissing…')
          : saving ? (reviews.some(review => standing(review) === 'approved') ? activeProgressText : 'Dismissing…')
          : explanation(reviews, singleModule ? moduleLabel : undefined)}</p>
      </div>
    </header>
    {!inChat && excerpt && <blockquote className="review-source">{excerpt.slice(0, 300)}</blockquote>}
    <ul className="review-items">
      {reviews.map(review => {
        const draft = drafts[review.reviewId];
        if (!draft) return null;
        const schema = schemaFor(review);
        const facts = recordFacts(draft.data, schema, { summary: true, limit: 4 });
        const done = standing(review) !== 'pending';
        const isDeleteItem = review.candidate.operation === 'delete';
        const opBadge = mixedOps && review.candidate.operation === 'delete' ? 'Delete'
          : mixedOps && review.candidate.operation === 'update' ? 'Update'
          : undefined;
        return <li key={review.reviewId} className={'review-item' + (draft.selected ? '' : ' is-skipped')}>
          {reviews.length > 1 && <input type="checkbox" aria-label={`Include ${recordTitle(draft.data) ?? kind}`} checked={draft.selected} disabled={busy || done}
            onChange={event => update(review.reviewId, { selected: event.target.checked })}/>}
          <div className="review-item-body">
            <div className="review-item-summary">
              <strong>{recordTitle(draft.data) ?? typeLabel(review.candidate.path)}</strong>
              {!singleModule && <span className="pill muted">{labelOf(review.candidate.module)}</span>}
              {opBadge && <span className="pill muted">{opBadge}</span>}
              {facts.length > 0 && <span className="review-facts">{facts.map(fact => <span key={fact.key} title={fact.label}>{fact.value}</span>)}</span>}
            </div>
            {!!review.recordChoices?.length && <label className="review-choice">Update which record?
              <select value={draft.recordId ?? ''} disabled={busy || done} onChange={event => update(review.reviewId, { recordId: event.target.value || undefined })}>
                <option value="">Choose a record</option>
                {review.recordChoices.map(choice => <option key={choice.recordId} value={choice.recordId}>{choice.label.split(' · ')[0]}</option>)}
              </select>
            </label>}
            {draft.editing && !done && !isDeleteItem && <fieldset className="review-editor" disabled={busy}>
              <RecordEditor schema={schema} value={draft.data} everyField={draft.allFields} onChange={data => update(review.reviewId, { data })}/>
              {!draft.allFields && <button type="button" className="text-button" onClick={() => update(review.reviewId, { allFields: true })}>Add more details</button>}
            </fieldset>}
          </div>
          {done ? (standing(review) === 'approved' ? <LoaderCircle className="spin" size={15} aria-label={approveBusyLabel}/> : null) : !isDeleteItem ?
            <button type="button" className="text-button review-edit" disabled={busy} aria-expanded={draft.editing}
              onClick={() => update(review.reviewId, { editing: !draft.editing })}>{draft.editing ? 'Done' : <><Pencil size={13}/> Edit</>}</button> : null}
        </li>;
      })}
    </ul>
    {error && <p className="background-error" role="alert">{error}</p>}
    {!saving && <footer className="review-request-actions">
      {canAutomate && <label className="background-check"><input type="checkbox" checked={automatic} disabled={busy} onChange={event => setAutomatic(event.target.checked)}/>
        Save routine {moduleLabel} records without asking next time</label>}
      <div className="review-actions">
        <button className="button primary" disabled={busy || !chosen.length || needsChoice} onClick={() => void decide(true)}>
          {acting === 'approved' ? <LoaderCircle className="spin" size={15}/> : <Check size={15}/>}
          {acting === 'approved' ? approveBusyLabel : approveIdleLabel}
        </button>
        <button className="button secondary" disabled={busy} onClick={() => void decide(false)}>
          {busy && acting !== 'approved' ? <><LoaderCircle className="spin" size={15}/> Dismissing…</> : reviews.length === 1 ? 'Dismiss' : 'Dismiss all'}
        </button>
      </div>
    </footer>}
  </article>;
}
