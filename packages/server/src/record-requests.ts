export const WATCHLIST_MODULE = 'https://enbox.id/modules/stock-watchlists/v2';
/** A watchlist holds one stock record per ticker. */
export const WATCHLIST_STOCK_PATH = 'watchlist/stock';
import type { CaptureInput } from './capture-service.js';

// "I'd like you to", "I’d love for you to", "could you please", "please go ahead and".
const directPrefix = /^\s*(?:please\s+)?(?:(?:i(?:['’]d|\s+would)?\s+(?:like|love|want|need)(?:\s+(?:for\s+)?you)?\s+to|(?:can|could|would|will)\s+you(?:\s+please)?)\s+)?(?:(?:please\s+)?go\s+ahead\s+and\s+)?(?:save|remember|record|log|store|add|track|watch|follow|keep\s+track)\b/i;

function tickerList(list?: string): string[] | undefined {
  if (!list) return;
  const tokens = list.trim().replace(/[.!]$/, '').split(/\s*(?:,|\band\b|&)\s*|\s+/i).filter(Boolean).map(value => value.replace(/^\$/, ''));
  if (!tokens.length || tokens.length > 20 || tokens.some(value => !/^[A-Z][A-Z0-9]{0,9}(?:[.-][A-Z0-9]{1,4})?$/.test(value))) return;
  return [...new Set(tokens)];
}

/** Only a complete, single-purpose command can use a receipt as its reply. */
export function standaloneWatchlistSymbols(text: string): string[] | undefined {
  if (!directPrefix.test(text)) return;
  const tail = text.replace(directPrefix, '').trim();
  const colon = tail.indexOf(':');
  if (colon < 0) return tickerList(tail.match(/^(.+?)\s+(?:to|in|on)\s+(?:my\s+)?watchlist[.!]?$/i)?.[1]);
  if (!/^(?:of\s+)?(?:(?:these|the following|the|my)\s+)?(?:stocks?|(?:stock\s+)?(?:tickers?|symbols?)|watchlist)(?:\s+for me)?$/i.test(tail.slice(0, colon).trim())) return;
  return tickerList(tail.slice(colon + 1));
}

/** A plain request to track ticker symbols means a watchlist, not ownership or
 * an unrequested briefing schedule. Preserve the symbols; no company lookup is
 * needed to save identifiers supplied by the user. */
export function watchlistCandidates(text: string, parentContextId?: string): CaptureInput['candidates'] | undefined {
  if (!directPrefix.test(text)) return;
  if (!/\b(?:track|watch|follow|add)\b/i.test(text) || !/\b(?:stocks?|tickers?|symbols?|watchlist)\b/i.test(text)) return;
  if (/\b(?:don't|do not|stop|remove|sold|sell|bought|own|holdings?|portfolio)\b/i.test(text)) return;
  const colon = text.indexOf(':');
  const dash = colon < 0 ? text.match(/\s+[-—]\s*([^:\n]+)$/)?.[1] : undefined;
  const toList = text.match(/\b(?:add|track|watch|follow)\s+(.+?)\s+(?:to|in|on)\s+(?:my\s+)?watchlist(?:\s+for\s+me)?[.!]?$/i)?.[1];
  const inlineList = text.match(/\b(?:[Ss]tocks?|[Tt]ickers?|[Ss]ymbols?)\s+(?:are\s+|like\s+|such\s+as\s+|being\s+)?(\$?[A-Z][A-Z0-9.-]*(?:(?:\s*(?:,|\band\b|&)\s*|\s+)\$?[A-Z][A-Z0-9.-]*)*)(?:\s+for\s+me)?[.!]?$/)?.[1];
  const list = colon >= 0 ? text.slice(colon + 1) : dash ?? toList ?? inlineList;
  return tickerList(list)?.map(symbol => ({ module: WATCHLIST_MODULE, path: WATCHLIST_STOCK_PATH, parentContextId, data: { symbol, state: 'watching' }, defaultedFields: ['state'], excerpt: text, confidence: 1, ambiguous: false }));
}

const anaphoricTail = /^(?:all\s+of\s+)?(?:that|those|them|these|this|it|both|each|every\s+one|the\s+(?:above|previous|rest|same|ones?)|(?:the\s+)?(?:first|second|third|last)\s+(?:one|ones|two|three|four|five|few))(?:\s+(?:events?|items?|records?|tasks?|links?|stocks?|tickers?|entries?|recipes?|bills?|expenses?|bookmarks?|notes?|ones?))?(?:\s+(?:to|in|into|on|under|for|with|as)\b|\s*[.!?]?$)/i;

const selfAdviceQuestion = /^\s*(?:(?:how|why|what|when|where|which|who)\s+(?:should|can|could|would|do|did|will)\s+i\b|(?:should|do|would)\s+i\b)/i;
const negatedClause = /^(?:please\s+)?(?:do\s+not|don['’]t|never|avoid|skip|no\s+need\s+to)\b/i;
const explicitSavePrefix = /^(?:please\s+)?(?:(?:i(?:['’]d|\s+would)?\s+(?:like|love|want|need)(?:\s+(?:for\s+)?you)?\s+to|(?:can|could|would|will)\s+(?:you|we)(?:\s+please)?)\s+)?(?:(?:please\s+)?go\s+ahead\s+and\s+)?/i;
const explicitSaveAction = /^(?:(?:save|remember|record|log|store|add|track|watch|keep\s+track(?:\s+of)?|bookmark|catalog(?:ue)?|schedule)\b|(?!follow\s+up\b)follow\s+(?:this|that|these|those|them|the\s+(?:stock|ticker|company|companies))\b|put\s+(?:this|that|these|those|it|them|\S+(?:\s+\S+){0,5}\s+(?:in|into|on|under|to)\s+(?:my|the)\b)|(?:create|make)\s+(?:me\s+|us\s+)?(?:(?:a|an|some|the|my)\s+)?(?:\w+\s+){0,2}(?:event|events|task|tasks|todo|todos|to-do|to-dos|reminder|reminders|note|notes|bookmark|bookmarks|expense|expenses|watchlist|watchlists|calendar|entry|entries|record|records|portfolio|holdings?|positions?|accounts?)\b(?!\s+(?:app|apps|dapp|dapps|dashboard|tracker|board|website|tool|viewer|workspace)\b))/i;

export function isDirectRecordRequest(text: string): boolean {
  if (watchlistCandidates(text)) return true;
  if (!directPrefix.test(text)) return false;
  const tail = text.replace(directPrefix, '').trim();
  if (!tail || (!/:/.test(tail) && anaphoricTail.test(tail.replace(/^of\s+/i, '')))) return false;
  return true;
}

/**
 * Returns true when the user explicitly asked Briand to save/catalog data
 * (including multi-step imperatives and anaphoric references like "add those
 * to my watchlist" or "find the top 3 links and bookmark them") so in-turn
 * `records_save` honors the direct request without downgrading non-sensitive
 * modules to manual Inbox review.
 */
export function isExplicitSaveRequest(text: string): boolean {
  if (isDirectRecordRequest(text)) return true;
  if (selfAdviceQuestion.test(text)) return false;
  for (const rawClause of text.split(/(?:[.!?;]+|\s*,\s*|\s+\b(?:and|then|but)\b\s+)/i)) {
    const clause = rawClause.trim();
    if (!clause || negatedClause.test(clause)) continue;
    const match = explicitSavePrefix.exec(clause);
    if (!match) continue;
    const action = clause.slice(match[0].length).trim();
    if (explicitSaveAction.test(action)) return true;
  }
  return false;
}

const explicitUpdateAction = /^(?:(?:update|edit|change|modify|mark|set|rename|fix|correct|adjust|move|reschedule|complete|check\s+off|reopen|bump|increase|decrease|replace)\b)(?!\s+(?:the\s+|an?\s+|this\s+|my\s+)?(?:app|apps|dapp|dapps|dashboard|tracker|website|interface|ui|preview)\b)/i;

/** Returns true when the user explicitly asked Briand to modify an existing saved record. */
export function isExplicitUpdateRequest(text: string): boolean {
  if (selfAdviceQuestion.test(text)) return false;
  for (const rawClause of text.split(/(?:[.!?;]+|\s*,\s*|\s+\b(?:and|then|but)\b\s+)/i)) {
    const clause = rawClause.trim();
    if (!clause || negatedClause.test(clause)) continue;
    const match = explicitSavePrefix.exec(clause);
    if (!match) continue;
    const action = clause.slice(match[0].length).trim();
    if (explicitUpdateAction.test(action)) return true;
  }
  return false;
}
