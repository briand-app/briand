const directPrefix =
  /^\s*(?:please\s+)?(?:(?:i(?:['’]d|\s+would)?\s+(?:like|love|want|need)(?:\s+(?:for\s+)?you)?\s+to|(?:can|could|would|will)\s+you(?:\s+please)?)\s+)?(?:(?:please\s+)?go\s+ahead\s+and\s+)?(?:save|remember|record|log|store|add|track|watch|follow|keep\s+track)\b/i;

const anaphoricTail =
  /^(?:all\s+of\s+)?(?:that|those|them|these|this|it|both|each|every\s+one|the\s+(?:above|previous|rest|same|ones?)|(?:the\s+)?(?:first|second|third|last)\s+(?:one|ones|two|three|four|five|few))(?:\s+(?:events?|items?|records?|tasks?|links?|stocks?|tickers?|entries?|recipes?|bills?|expenses?|bookmarks?|notes?|ones?))?(?:\s+(?:to|in|into|on|under|for|with|as)\b|\s*[.!?]?$)/i;

const selfAdviceQuestion =
  /^\s*(?:(?:how|why|what|when|where|which|who)\s+(?:should|can|could|would|do|did|will)\s+i\b|(?:should|do|would)\s+i\b)/i;
const negatedClause = /^(?:please\s+)?(?:do\s+not|don['’]t|never|avoid|skip|no\s+need\s+to)\b/i;
const explicitSavePrefix =
  /^(?:please\s+)?(?:(?:i(?:['’]d|\s+would)?\s+(?:like|love|want|need)(?:\s+(?:for\s+)?you)?\s+to|(?:can|could|would|will)\s+(?:you|we)(?:\s+please)?)\s+)?(?:(?:please\s+)?go\s+ahead\s+and\s+)?/i;
const clauseSplitPattern =
  /(?:[.!?;]+|\s*,\s*|\s+\b(?:and|then|but)\b\s+(?=(?:please\s+)?(?:(?:i(?:['’]d|\s+would)?\s+(?:like|love|want|need)|(?:can|could|would|will)\s+(?:you|we)|go\s+ahead\s+and|do\s+not|don['’]t|never|avoid|skip|no\s+need\s+to|save|remember|record|log|store|add|track|watch|follow|keep\s+track|bookmark|catalog(?:ue)?|schedule|put|create|make|build|generate|design|turn|convert|craft|spin\s+up|update|edit|revise|redesign|improve|remove|change|fix|refresh|rebuild|modify|upgrade|extend|explain|tell|show|find|search|look\s+up|check|keep|use|switch|set|rename|mark|delete)\b)))/i;

const appRevisionAddClause =
  /^(?:add\b.+\b(?:to|in|into|on|for)\s+(?:the|this|that|my|our)\s+(?:[\w-]+\s+){0,4}(?:app|apps|dapp|dapps|micro-?apps?|micro-?dapps?|mini-?apps?|web\s+apps?|webapps?|dashboards?|trackers?|viewers?|websites?|applications?|workspaces?|interfaces?|portals?|previews?|ui)\b|add\s+(?:me\s+|us\s+)?(?:(?:a|an|the|my)\s+)?(?:[\w-]+\s+){0,3}(?:dark\s+mode|light\s+mode|theme|toggle|button|sidebar|modal|drawer|toolbar|filter\s+bar|search\s+bar|widget|tooltip|app|dapp|micro-?app|micro-?dapp|dashboard|preview)\b(?!.*\b(?:to|in|into|on|under)\s+(?:my|the|our)\s+(?:[\w-]+\s+){0,2}(?:watchlist|watchlists|calendar|notes?|tasks?|todos?|to-dos?|bookmarks?|expenses?|events?|places?|recipes?|goals?|habits?|portfolio|holdings?|collection|wallet|dwn)\b))/i;
const appViewCreateClause =
  /^(?:create|make)\s+(?:me\s+|us\s+)?(?:(?:a|an|some|the|my)\s+)?(?:(?:interactive|live|personal|custom|standalone|web)\s+(?:[\w-]+\s+){0,2}(?:calendar|agenda|schedule|planner|map|explorer|visualizer|board|gallery|organizer|showcase|itinerary|portfolio|watchlist)\b|(?:[\w-]+\s+){0,3}(?:calendar|agenda|schedule|planner|map|explorer|visualizer|board|gallery|organizer|showcase|itinerary|portfolio|watchlist)\s+(?:from|using|with|for|over|out\s+of)\s+(?:my|the|our)\s+(?:saved|existing|stored|current)\b)/i;
const explicitSaveAction =
  /^(?:(?:save|remember|record|log|store|add|track|watch|keep\s+track(?:\s+of)?|bookmark|catalog(?:ue)?|schedule)\b|(?!follow\s+up\b)follow\s+(?:this|that|these|those|them|the\s+(?:stock|ticker|company|companies))\b|put\s+(?:this|that|these|those|it|them|\S+(?:\s+\S+){0,5}\s+(?:in|into|on|under|to)\s+(?:my|the)\b)|(?:create|make)\s+(?:me\s+|us\s+)?(?:(?:a|an|some|the|my)\s+)?(?:\w+\s+){0,2}(?:event|events|task|tasks|todo|todos|to-do|to-dos|reminder|reminders|note|notes|bookmark|bookmarks|expense|expenses|watchlist|watchlists|calendar|entry|entries|record|records|portfolio|holdings?|positions?|accounts?)\b(?!\s+(?:app|apps|dapp|dapps|dashboard|tracker|board|website|tool|viewer|workspace)\b))/i;
const explicitUpdateAction =
  /^(?:(?:update|edit|change|modify|mark|set|rename|fix|correct|adjust|move|reschedule|complete|check\s+off|reopen|bump|increase|decrease|replace)\b)(?!\s+(?:the\s+|an?\s+|this\s+|my\s+)?(?:[\w-]+\s+){0,2}(?:app|apps|dapp|dapps|micro-?apps?|micro-?dapps?|dashboard|tracker|website|interface|ui|preview)\b)/i;

const splitClauses = (text: string) =>
  text
    .split(clauseSplitPattern)
    .map(part => part.trim())
    .filter(Boolean);

const stripPrefix = (clause: string) => clause.replace(explicitSavePrefix, '').trim();

const isAppFeatureAdd = (action: string, request: string) =>
  /^add\s+/i.test(action) &&
  !/\b(?:to|into|in|under|on)\s+(?:my|the|our)\b/i.test(action) &&
  /\b(?:apps?|dapps?|micro-?apps?|micro-?dapps?|dashboards?|trackers?|interactive\s+(?:calendars?|maps?|agendas?|planners?))\b/i.test(
    request,
  ) &&
  /^add\s+(?:(?:a|an|the)\s+)?(?:[\w-]+\s+){0,2}(?:maps?|views?|filters?|charts?|search|sorting|tabs?|navigation)(?:\s+(?:and|with|for|by)\b|$)/i.test(
    action,
  );

const isAppClause = (action: string, request: string) =>
  appRevisionAddClause.test(action) || appViewCreateClause.test(action) || isAppFeatureAdd(action, request);

export function isDirectRecordRequest(text: string): boolean {
  if (!directPrefix.test(text)) return false;
  const stripped = stripPrefix(splitClauses(text)[0] ?? text.trim());
  if (isAppClause(stripped, text)) return false;
  const tail = text.replace(directPrefix, '').trim();
  return Boolean(tail) && (/:/.test(tail) || !anaphoricTail.test(tail.replace(/^of\s+/i, '')));
}

export function isExplicitSaveRequest(text: string): boolean {
  if (isDirectRecordRequest(text)) return true;
  if (selfAdviceQuestion.test(text)) return false;
  for (const clause of splitClauses(text)) {
    if (negatedClause.test(clause)) continue;
    const action = stripPrefix(clause);
    if (!isAppClause(action, text) && explicitSaveAction.test(action)) return true;
  }
  return false;
}

export function isExplicitUpdateRequest(text: string): boolean {
  if (selfAdviceQuestion.test(text)) return false;
  return splitClauses(text).some(
    clause => !negatedClause.test(clause) && explicitUpdateAction.test(stripPrefix(clause)),
  );
}
