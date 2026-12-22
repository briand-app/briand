import type { BackgroundDataResult } from '@briand/shared/background-data';
import { isRecord } from '@briand/shared/record-schema';
import type { JobExecutionContext } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import type { CaptureInput } from '../capture-service.js';
import {
  standaloneWatchlistSymbols,
  WATCHLIST_MODULE,
  WATCHLIST_STOCK_PATH,
  watchlistCandidates,
} from '../record-requests.js';
import { confirmedWatchlistAnswer, workspaceAnswer } from './intent.js';
import type { BackgroundChatInput, ChatCheckpoint, ChatSaveRecordsFn } from './types.js';

/** Zero-LLM fast-path for explicit stock-watchlist ticker lists ("Track AAPL, NVDA"). */
export async function runDirectWatchlistCapture(params: {
  workspace: BackgroundWorkspace;
  owner: string;
  input: BackgroundChatInput;
  context: JobExecutionContext;
  state: ChatCheckpoint;
  directWatchlistTickers: NonNullable<CaptureInput['candidates']>;
  saveRecords: ChatSaveRecordsFn;
  persist: (stage: string) => void;
  setPrefetchedStatus: (status: BackgroundDataResult) => void;
}): Promise<void> {
  const { workspace, owner, input, context, state, directWatchlistTickers, saveRecords, persist, setPrefetchedStatus } =
    params;
  const access = await workspace.data(owner, { operation: 'status' }, context);
  setPrefetchedStatus(access);
  if (!access.modules?.includes(WATCHLIST_MODULE)) {
    // Show proposed stock records in a review first and add Stock Watchlists only on owner approval.
    const outcome = await saveRecords('direct', directWatchlistTickers);
    const records =
      isRecord(outcome.result) && Array.isArray(outcome.result.records)
        ? (outcome.result.records as Array<{ status?: string }>)
        : [];
    if (
      !state.attachments!.length &&
      standaloneWatchlistSymbols(input.text) &&
      records.length > 0 &&
      records.every(r => r.status === 'disabled')
    ) {
      state.answer = workspaceAnswer('Okay, nothing was added to your watchlist.');
    }
    state.directCaptureDone = true;
    persist('direct_request_completed');
    return;
  }

  const lists = await workspace.capture.records(owner, WATCHLIST_MODULE, 'watchlist', context);
  const parent = lists.length === 1 ? lists[0].contextId : undefined;
  if (lists.length === 0) {
    const outcome = await saveRecords('direct', [
      {
        key: 'watchlist-root',
        module: WATCHLIST_MODULE,
        path: 'watchlist',
        data: { name: 'My watchlist' },
        excerpt: input.text,
        confidence: 1,
      },
      ...directWatchlistTickers.map(candidate => ({ ...candidate, parentKey: 'watchlist-root' })),
    ]);
    const symbols = !state.attachments!.length && standaloneWatchlistSymbols(input.text);
    if (symbols) {
      const createdLists = await workspace.capture.records(owner, WATCHLIST_MODULE, 'watchlist', context);
      const createdParent = createdLists[0]?.contextId;
      if (createdParent) {
        const confirmed = await confirmedWatchlistAnswer(symbols, outcome.result, () =>
          workspace.capture.records(owner, WATCHLIST_MODULE, WATCHLIST_STOCK_PATH, context, undefined, createdParent),
        );
        if (confirmed) state.answer = workspaceAnswer(confirmed);
      }
    }
  } else if (parent) {
    const existingStocks = await workspace.capture.records(
      owner,
      WATCHLIST_MODULE,
      WATCHLIST_STOCK_PATH,
      context,
      undefined,
      parent,
    );
    // If Pass 1 staged reviews before Watchlists access was granted, attach the now-readable
    // parent and existing stock recordIds directly onto the pending checkpoint so deduplication
    // preserves existing stock metadata (exchange/name) before writing.
    const existingTask = state.saves?.direct;
    if (existingTask && isRecord(existingTask.checkpoint) && Array.isArray(existingTask.checkpoint.candidates)) {
      for (const cand of existingTask.checkpoint.candidates as Array<Record<string, unknown>>) {
        if (cand.module !== WATCHLIST_MODULE || cand.path !== WATCHLIST_STOCK_PATH) continue;
        if (!cand.parentContextId) cand.parentContextId = parent;
        delete cand.needsPlacement;
        if (!cand.recordId && isRecord(cand.data) && typeof cand.data.symbol === 'string') {
          const sym = cand.data.symbol.toUpperCase();
          const matches = existingStocks.filter(
            rec => typeof rec.data.symbol === 'string' && rec.data.symbol.toUpperCase() === sym,
          );
          if (matches.length === 1) {
            cand.recordId = matches[0].id;
            cand.data = { ...cand.data, symbol: matches[0].data.symbol };
            if (!Array.isArray(cand.defaultedFields)) cand.defaultedFields = ['state'];
          }
        }
      }
    }
    const candidatesWithExisting = (watchlistCandidates(input.text, parent) ?? []).map(candidate => {
      const sym = typeof candidate.data.symbol === 'string' ? candidate.data.symbol.toUpperCase() : '';
      const matches = sym
        ? existingStocks.filter(rec => typeof rec.data.symbol === 'string' && rec.data.symbol.toUpperCase() === sym)
        : [];
      if (matches.length !== 1) return candidate;
      const target = matches[0];
      // Preserve existing symbol casing/metadata when updating an already-tracked ticker.
      return { ...candidate, recordId: target.id, data: { ...candidate.data, symbol: target.data.symbol } };
    });
    const outcome = await saveRecords('direct', candidatesWithExisting);
    const symbols = !state.attachments!.length && standaloneWatchlistSymbols(input.text);
    if (symbols) {
      const confirmed = await confirmedWatchlistAnswer(symbols, outcome.result, () =>
        workspace.capture.records(owner, WATCHLIST_MODULE, WATCHLIST_STOCK_PATH, context, undefined, parent),
      );
      if (confirmed) state.answer = workspaceAnswer(confirmed);
    }
  } else if (lists.length > 1) {
    const names = lists
      .slice(0, 8)
      .map(list => String(list.data.name || list.id))
      .join(', ');
    state.answer = workspaceAnswer(`Which watchlist should receive these symbols? Available lists include ${names}.`);
  }
  state.directCaptureDone = true;
  persist('direct_request_completed');
}
