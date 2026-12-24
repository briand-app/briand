import { sanitizeAttachmentRefs } from '@briand/shared/attachments';
import type { BackgroundJobStatus } from '@briand/shared/background-jobs';
import { isRecord } from '@briand/shared/record-schema';
import { JobExecutionError } from '../background-job-runner.js';
import { knownTimeZone } from '../record-repair.js';
import type { BackgroundChatInput } from './types.js';

const PERSONAL_OR_RECORD_CUE_PATTERN =
  /\b(i|i['’]m|i['’]ve|i['’]d|i['’]ll|my|mine|myself|we|we['’]re|our|ours|us|about me|for me|know me|call me|remember|recall|remind|saved|save|store|keep|track|log|add|update|edit|change|delete|remove|forget|record|records|list|watchlist|stock|stocks|portfolio|holding|holdings|budget|expense|expenses|bill|bills|calendar|schedule|event|events|meeting|meetings|appointment|note|notes|task|tasks|todo|habit|goal|goals|profile|preference|preferences|app|preview|publish|inbox|wallet|enbox|dwn|connector|file|files|attachment|chart|graph|csv|pdf|image|picture|photo|draw|generate|create|build|analyze|analyse|compare|plan|design|calculate|debug|code|script|catalog|catalogue|cataloging|cataloguing|collection|collections|schema|benchmark|benchmarks|hardware|dataset|inventory|database|yesterday|tomorrow|tonight|today|this week|last week|next week|last month|next month)\b/i;

const DEEP_REASONING_CUE_PATTERN =
  /\b(analyze|analyse|compare|contrast|plan|design|architect|calculate|compute|prove|derive|debug|diagnose|refactor|optimize|code|script|algorithm|strategy|tradeoff|trade-off|step by step|in detail|thoroughly|summarize|review|audit|build|create|save|track|update|delete|chart|csv|budget|portfolio|watchlist)\b/i;

const LIVE_OR_WEB_CUE_PATTERN =
  /\b(weather|forecast|temperature|rain|snow|storm|wind|humidity|air quality|news|headlines?|score|scores|standings|price|prices|quote|market|crypto|exchange rate|traffic|flight|flights|open now|hours|latest|recent|recently|current|currently|live|right now|breaking|who won|what happened|release|version|search|look up|lookup|google|browse|web|website|url)\b|https?:\/\//i;

export const isSimpleGeneralTurn = (text: string): boolean => {
  const trimmed = text.trim();
  return Boolean(trimmed) && trimmed.length <= 280 && !PERSONAL_OR_RECORD_CUE_PATTERN.test(trimmed);
};

export const needsLiveWebLookup = (text: string): boolean => LIVE_OR_WEB_CUE_PATTERN.test(text.trim());

export const needsDeepReasoning = (text: string): boolean => {
  const trimmed = text.trim();
  return trimmed.length > 300 || DEEP_REASONING_CUE_PATTERN.test(trimmed);
};

export function validateBackgroundChat(value: unknown): BackgroundChatInput {
  if (
    !isRecord(value) ||
    typeof value.text !== 'string' ||
    value.text.length > 32000 ||
    typeof value.conversationKey !== 'string' ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(value.conversationKey) ||
    (value.conversationId !== undefined &&
      (typeof value.conversationId !== 'string' || value.conversationId.length > 256))
  )
    throw new JobExecutionError('INVALID_CHAT', 'Provide a message and a stable conversation key.', false);
  for (const [key, label] of [
    ['voiceMode', 'Voice mode'],
    ['quickCapture', 'Quick capture flag'],
    ['voiceDump', 'Voice dump flag'],
  ] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean')
      throw new JobExecutionError('INVALID_CHAT', `${label} must be a boolean.`, false);
  }
  if (value.planPreview !== undefined && !['auto', 'always', 'never'].includes(String(value.planPreview)))
    throw new JobExecutionError('INVALID_CHAT', 'Invalid plan preview mode.', false);
  const attachments = sanitizeAttachmentRefs(value.attachments).map(
    ({ analysis: _analysis, pendingSync: _pending, ...ref }) => ref,
  );
  if (!value.text.trim() && !attachments.length)
    throw new JobExecutionError('EMPTY_CHAT', 'Enter a message or attach a file.', false);
  const timeZone = knownTimeZone(value.timeZone);
  return {
    text: value.text,
    conversationKey: value.conversationKey,
    ...(value.conversationId ? { conversationId: value.conversationId } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(timeZone ? { timeZone } : {}),
    ...(value.voiceMode ? { voiceMode: true } : {}),
    ...(value.quickCapture ? { quickCapture: true } : {}),
    ...(value.voiceDump ? { voiceDump: true } : {}),
    ...(value.planPreview ? { planPreview: value.planPreview as BackgroundChatInput['planPreview'] } : {}),
  };
}

// ── Unified English clause/intent engine ──

const SELF_ADVICE_RE =
  /^\s*(?:(?:how|why|what|when|where|which|who)\s+(?:should|can|could|would|do|did|will)\s+i\b|(?:should|do|would)\s+i\b)/i;
const DELETE_QUESTION_RE = /^\s*(?:(?:can|could)\s+i\b|what\s+happens\s+if\b|is\s+it\s+possible\s+to\b|explain\b)/i;
const NEGATED_CLAUSE_RE = /^(?:please\s+)?(?:do\s+not|don['’]t|never|avoid|skip|no\s+need\s+to)\b/i;
const POLITE_PREFIX_RE =
  /^(?:(?:please|also|now|first)\s+)*(?:(?:i(?:['’]d|\s+would)?\s+(?:like|love|want|need)(?:\s+(?:for\s+)?you)?\s+to|(?:can|could|would|will)\s+(?:you|we)(?:\s+please)?|let['’]s|we\s+should)\s+)?(?:(?:please|first)\s+)*(?:go\s+ahead\s+and\s+)?/i;
const CLAUSE_SPLIT_RE =
  /(?:[.!?;,\n]+|\s+\b(?:and\s+then|and|then|but)\b\s+(?=(?:please\s+|first\s+)?(?:(?:i(?:['’]d|\s+would)?\s+(?:like|love|want|need)|(?:can|could|would|will)\s+(?:you|we)|let['’]s|we\s+should|go\s+ahead\s+and|do\s+not|don['’]t|never|avoid|skip|no\s+need\s+to|save|remember|record|log|store|add|track|watch|follow|keep\s+track|bookmark|catalog(?:ue)?|schedule|put|create|make|build|generate|design|turn|convert|craft|spin\s+up|update|edit|revise|redesign|improve|remove|change|fix|refresh|rebuild|modify|upgrade|extend|explain|tell|show|find|search|look\s+up|check|keep|use|switch|set|rename|mark|delete|publish|deploy)\b)))/i;

const APP_TARGET_NOUN_PAT =
  '(?:app|apps|dapp|dapps|micro-?apps?|micro-?dapps?|mini-?apps?|mini\\s+app|web\\s+apps?|webapps?|dashboards?|trackers?|viewers?|websites?|applications?|tools?|kanban|boards?|workspaces?|interfaces?|portals?|previews?|uis?)';
const APP_INTERACTIVE_TARGET_PAT =
  '(?:(?:interactive|live|personal|custom|standalone|web)\\s+(?:[\\w-]+\\s+){0,2}(?:maps?|calendars?|agendas?|planners?|explorers?|visualizers?|managers?|gallery|galleries|organizers?|showcases?|schedules?|itinerary|itineraries)|explorers?|visualizers?|gallery|galleries|showcases?)';
export const APP_UI_FEATURE_PAT =
  '(?:(?:pie|bar|line|area|donut|doughnut|scatter|sparkline)?\\s*charts?|graphs?|plots?|(?:search|filter|progress|nav|status|side)\\s+bars?|(?:calendar|data|card|photo)?\\s*grids?|(?:map|weekly|daily|monthly|agenda|timeline|kanban|board|grid|list|table|calendar|card|split|compact|detail)\\s+views?|filters?|breakdowns?|toggles?|columns?|tabs?|widgets?|kanban|(?:dark|light)\\s+mode|themes?|color\\s+schemes?|colors?|colours?|fonts?|layouts?|styles?|buttons?|countdown\\s+timers?|headers?|footers?|sidebars?|drawers?|modals?|panels?|toolbars?|tooltips?|dropdowns?|sorting|sort\\s+by|pagination|badges?|darker|lighter)';
const APP_TARGET_NOUN_RE = new RegExp(`\\b${APP_TARGET_NOUN_PAT}\\b`, 'i');
const APP_INTERACTIVE_TARGET_RE = new RegExp(`\\b${APP_INTERACTIVE_TARGET_PAT}\\b`, 'i');
export const APP_UI_FEATURE_RE = new RegExp(`\\b${APP_UI_FEATURE_PAT}\\b`, 'i');

const RECORD_NOUN_PAT =
  '(?:event|events|task|tasks|todo|todos|to-do|to-dos|reminder|reminders|note|notes|bookmark|bookmarks|expense|expenses|receipt|receipts|recipe|recipes|contact|contacts|goal|goals|habit|habits|bill|bills|place|places|workout|workouts|run|runs|watchlist|watchlists|calendar|entry|entries|record|records|stock|stocks|ticker|tickers|portfolio|holdings?|positions?|accounts?|transactions?|payments?|appointments?|meetings?)';
const MODIFIER_WORD_PAT =
  '(?:(?!(?:to|for|in|into|on|under|of|from|with|over|by|about|across|per|my|the|our|this|that)\\b)[\\w-]+\\s+)';
const COLLECTION_TARGET_RE = new RegExp(
  `\\b(?:to|in|into|on|under)\\s+(?:my|the|our)\\s+(?:[\\w-]+\\s+){0,2}(?:watchlist|watchlists|calendar|events?|places?|bookmarks?|notes?|tasks?|todos?|to-dos?|reminders?|expenses?|receipts?|recipes?|contacts?|goals?|habits?|portfolio|holdings?|positions?|accounts?|collection|collections|wallet|dwn)\\b(?!\\s+${APP_TARGET_NOUN_PAT}\\b)`,
  'i',
);

const DIRECT_RECORD_PREFIX_RE =
  /^\s*(?:please\s+)?(?:(?:i(?:['’]d|\s+would)?\s+(?:like|love|want|need)(?:\s+(?:for\s+)?you)?\s+to|(?:can|could|would|will)\s+you(?:\s+please)?)\s+)?(?:(?:please\s+)?go\s+ahead\s+and\s+)?(?:save|remember|record|log|store|add|track|watch|follow|keep\s+track)\b/i;
const ANAPHORIC_TAIL_RE =
  /^(?:all\s+of\s+)?(?:that|those|them|these|this|it|both|each|every\s+one|the\s+(?:above|previous|rest|same|ones?)|(?:the\s+)?(?:first|second|third|last)\s+(?:one|ones|two|three|four|five|few))(?:\s+(?:events?|items?|records?|tasks?|links?|stocks?|tickers?|entries?|recipes?|bills?|expenses?|bookmarks?|notes?|ones?))?(?:\s+(?:to|in|into|on|under|for|with|as)\b|\s*[.!?]?$)/i;

const UI_FEATURE_ADD_RE = new RegExp(
  `^(?:add|put)\\s+(?:me\\s+|us\\s+)?(?:(?:a|an|the|some)\\s+)?(?:[\\w-]+\\s+){0,3}${APP_UI_FEATURE_PAT}(?=\\s*(?:$|[.!?,;]|(?:to|in|into|on|under|for|by|with|that|which|at|above|below|next|and)\\b))`,
  'i',
);
const UI_STATE_REMEMBER_RE = new RegExp(
  `^remember\\s+(?:(?:the|this|that|my|our)\\s+)?(?:(?:last|current|active|selected|previous|chosen|preferred|default|open|expanded|collapsed)\\s+){0,3}(?:${APP_UI_FEATURE_PAT}|state|selection|selections|sort\\s+order|scroll(?:\\s+position)?|zoom(?:\\s+level)?|layout|settings?)\\b`,
  'i',
);
const APP_CLAUSE_ADD_RE = new RegExp(
  `^add\\b.+\\b(?:to|in|into|on|for)\\s+(?:the|this|that|my|our)\\s+(?:[\\w-]+\\s+){0,4}${APP_TARGET_NOUN_PAT}\\b`,
  'i',
);
const APP_VIEW_CREATE_RE =
  /^(?:create|make)\s+(?:me\s+|us\s+)?(?:(?:a|an|some|the|my)\s+)?(?:(?:interactive|live|personal|custom|standalone|web)\s+(?:[\w-]+\s+){0,2}(?:calendar|agenda|schedule|planner|map|explorer|visualizer|board|gallery|organizer|showcase|itinerary|portfolio|watchlist)\b|(?:[\w-]+\s+){0,3}(?:calendar|agenda|schedule|planner|map|explorer|visualizer|board|gallery|organizer|showcase|itinerary|portfolio|watchlist)\s+(?:from|using|with|for|over|out\s+of)\s+(?:my|the|our)\s+(?:saved|existing|stored|current)\b)/i;

const EXPLICIT_SAVE_VERB_RE =
  /^(?:save|remember|record|log|store|bookmark|catalog(?:ue)?|schedule)\b(?!\s+(?:the\s+|this\s+|that\s+|my\s+|our\s+)?(?:app|apps|dapp|dapps|micro-?apps?|micro-?dapps?|changes?|edits?|preview|version)\b)/i;
const CONCRETE_RECORD_RE = new RegExp(
  `^(?:add|put|create|make)\\s+(?:me\\s+|us\\s+)?(?:(?:a|an|some|the|my|our|new|\\d+)\\s+){0,3}${MODIFIER_WORD_PAT}{0,2}${RECORD_NOUN_PAT}\\b(?!\\s+(?:${APP_TARGET_NOUN_PAT}|${APP_UI_FEATURE_PAT}|views?|summaries|summary|editors?|lists?|tables?|forms?|timers?|counters?|modes?|cards?|banners?|dialogs?|popups?|pages?|screens?|sections?|menus?|pickers?|selectors?|sliders?|inputs?|checkboxes?|switches?|icons?|maps?|agendas?|planners?|galleries|gallery|showcases?|managers?|organizers?|sort|search|navigation|export|exports|import|imports)\\b)`,
  'i',
);
const TRACK_CONCRETE_RE =
  /^(?:(?:track|watch|keep\s+track(?:\s+of)?)\s+(?:(?:these|those|them|this|that|the\s+(?:above|following|new|stocks?|tickers?|events?|tasks?|items?|expenses?|bills?|links?))\b|.*:)|follow\s+(?:this|that|these|those|them|the\s+(?:stock|ticker|company|companies))\b|(?:track|watch|keep\s+track(?:\s+of)?)\b.+\b(?:to|in|into|on|under)\s+(?:my|the|our)\s+)/i;
const ADD_TICKERS_RE =
  /^[Aa]dd\s+(?:these\s+|the\s+)?(\$?[A-Z]{2,5}(?:\.[A-Z])?(?:\s*(?:,|and)\s*\$?[A-Z]{2,5}(?:\.[A-Z])?)*)(?:\s*(?:$|[.!?,;])|\s+(?:to|in|into|on|under|at|for|with)\b)/;
const NON_TICKER_ACRONYMS = new Set(
  'UI UX AI ML AR VR API URL URI CSS HTML JSON CSV PDF ICS SVG PNG JPG GIF XML YAML SQL KPI FAQ CTA TOC SEO RSS RTL LTR FAB NAV SSO MFA GPS QR ID RGB HEX OK AM PM UTC'.split(
    ' ',
  ),
);
const EXPLICIT_UPDATE_ACTION_RE = new RegExp(
  `^(?:update|edit|change|modify|mark|set|rename|fix|correct|adjust|move|reschedule|complete|check\\s+off|reopen|bump|increase|decrease|replace)\\b(?!\\s+(?:the\\s+|an?\\s+|this\\s+|my\\s+)?(?:[\\w-]+\\s+){0,2}${APP_TARGET_NOUN_PAT}\\b)`,
  'i',
);
const NEGATED_APP_BUILD_RE = new RegExp(
  `\\b(?:do not|don['’]t|never|without|avoid)\\s+(?:\\w+\\s+){0,2}(?:build\\w*|creat\\w*|mak\\w*|generat\\w*|updat\\w*|revis\\w*|edit\\w*)\\s+(?:(?:me|us)\\s+)?(?:(?:a|an|the|any|another|new|my|our)\\s+)?(?:(?:[\\w-]+\\s+){0,2}${APP_TARGET_NOUN_PAT}|${APP_INTERACTIVE_TARGET_PAT}|(?:one|anything)(?=\\s*(?:$|[.!?,;]|for\\b|yet\\b|now\\b|please\\b))|it(?=\\s*(?:$|[.!?,;]|yet\\b|now\\b|please\\b)))\\b`,
  'i',
);
const APP_COMMAND_RE =
  /(?:^|[.!?;,]\s*|\b(?:and|then)\s+)(?:please\s+)?(?:(?:could|can|will|would)\s+(?:you|we)(?:\s+please)?\s+|I\s+(?:want|need|would\s+like)\s+(?:you\s+)?to\s+|(?:let['’]s|we\s+should)\s+)?(?:make|build|create|generate|design|turn|convert|craft|spin\s+up|put\s+together|give me|show me|I(?:['’]d like| want| need| would like))\b/gi;
const APP_REVISION_RE =
  /(?:^|[.!?;,]\s*|\b(?:and|then)\s+)(?:(?:please|also|now)\s+)*(?:(?:can|could|would|will)\s+(?:you|we)(?:\s+please)?\s+|i(?:['’]d|\s+would)?\s+(?:like|want|need)(?:\s+(?:for\s+)?you)?\s+to\s+|(?:let['’]s|we\s+should)\s+)?(?:revise|update|edit|redesign|improve|add|remove|change|fix|switch|tweak|polish|adjust|move|rename|show|hide|style|make|enable|disable)\b/gi;
export const EXPLICIT_DELETE_CLAUSE_RE = new RegExp(
  `(?:^|[.!?;,]\\s*|\\b(?:and|then)\\s+)(?:(?:please|also|now)\\s+)*(?:(?:i(?:['’]d|\\s+would)?\\s+(?:like|love|want|need)(?:\\s+(?:for\\s+)?you)?\\s+to|(?:can|could|would|will)\\s+(?:you|we)(?:\\s+please)?|let['’]s|we\\s+should)\\s+)?(?:delete|remove|erase|drop|clear|unbookmark|unfollow|cancel)\\b(?!\\s+(?:the\\s+|an?\\s+|this\\s+|that\\s+|my\\s+|our\\s+)?(?:[\\w-]+\\s+){0,2}${APP_TARGET_NOUN_PAT}\\b)`,
  'i',
);

export const splitIntentClauses = (text: string, splitExceptions = false): string[] =>
  text
    .split(splitExceptions ? /[.!?;,\n]+|\b(?:and\s+then|then|and|but)\b|(?=\b(?:without|except)\b)/i : CLAUSE_SPLIT_RE)
    .map(part => part.trim())
    .filter(Boolean);

const stripIntentPrefix = (clause: string): string => clause.replace(POLITE_PREFIX_RE, '').trim();

const isUiOrAppClause = (action: string, request: string): boolean =>
  UI_STATE_REMEMBER_RE.test(action) ||
  UI_FEATURE_ADD_RE.test(action) ||
  APP_CLAUSE_ADD_RE.test(action) ||
  APP_VIEW_CREATE_RE.test(action) ||
  (/^add\s+/i.test(action) &&
    !/\b(?:to|into|in|under|on)\s+(?:my|the|our)\b/i.test(action) &&
    /\b(?:apps?|dapps?|micro-?apps?|micro-?dapps?|dashboards?|trackers?|interactive\s+(?:calendars?|maps?|agendas?|planners?))\b/i.test(
      request,
    ) &&
    /^add\s+(?:(?:a|an|the)\s+)?(?:[\w-]+\s+){0,2}(?:maps?|views?|filters?|charts?|search|sorting|tabs?|navigation)(?:\s+(?:and|with|for|by)\b|$)/i.test(
      action,
    ));

const isAddTickersClause = (action: string): boolean => {
  const symbols = ADD_TICKERS_RE.exec(action)?.[1]?.match(/[A-Z]{2,5}(?:\.[A-Z])?/g) ?? [];
  return symbols.length > 0 && symbols.every(sym => !NON_TICKER_ACRONYMS.has(sym));
};

/** Shared save-clause detector. `appBuildMode` ignores generic app-feature clauses (e.g. "track spending by category"). */
function hasExplicitSaveClause(text: string, appBuildMode: { isRevision: boolean } | false): boolean {
  if (SELF_ADVICE_RE.test(text)) return false;
  for (const clause of splitIntentClauses(text)) {
    if (NEGATED_CLAUSE_RE.test(clause)) continue;
    const action = stripIntentPrefix(clause);
    if (!action || isUiOrAppClause(action, text)) continue;
    if (EXPLICIT_SAVE_VERB_RE.test(action)) return true;
    if (/^(?:add|put)\b/i.test(action) && (COLLECTION_TARGET_RE.test(action) || isAddTickersClause(action)))
      return true;
    if (/^(?:add|put)\b/i.test(action) && CONCRETE_RECORD_RE.test(action)) return true;
    if (appBuildMode) {
      if (requestedAppChange(clause, appBuildMode.isRevision, false)) continue;
      if (TRACK_CONCRETE_RE.test(action) || CONCRETE_RECORD_RE.test(action)) return true;
    } else if (
      /^(?:add|track|watch|keep\s+track(?:\s+of)?)\b|put\s+(?:this|that|these|those|it|them|\S+(?:\s+\S+){0,5}\s+(?:in|into|on|under|to)\s+(?:my|the)\b)/i.test(
        action,
      ) ||
      TRACK_CONCRETE_RE.test(action) ||
      CONCRETE_RECORD_RE.test(action)
    ) {
      return true;
    }
  }
  return false;
}

export function isDirectRecordRequest(text: string): boolean {
  if (!DIRECT_RECORD_PREFIX_RE.test(text)) return false;
  const stripped = stripIntentPrefix(splitIntentClauses(text)[0] ?? text.trim());
  if (isUiOrAppClause(stripped, text)) return false;
  const tail = text.replace(DIRECT_RECORD_PREFIX_RE, '').trim();
  return Boolean(tail) && (/:/.test(tail) || !ANAPHORIC_TAIL_RE.test(tail.replace(/^of\s+/i, '')));
}

export const isExplicitSaveRequest = (text: string): boolean =>
  isDirectRecordRequest(text) || hasExplicitSaveClause(text, false);

export const requiresSaveBeforeBuild = (text: string, isRevision: boolean): boolean =>
  hasExplicitSaveClause(text, { isRevision });

export const isExplicitUpdateRequest = (text: string): boolean =>
  !SELF_ADVICE_RE.test(text) &&
  splitIntentClauses(text).some(
    clause => !NEGATED_CLAUSE_RE.test(clause) && EXPLICIT_UPDATE_ACTION_RE.test(stripIntentPrefix(clause)),
  );

export const isExplicitDeleteRequest = (text: string): boolean =>
  !SELF_ADVICE_RE.test(text) && !DELETE_QUESTION_RE.test(text) && EXPLICIT_DELETE_CLAUSE_RE.test(text);

export function requestedPublication(text: string): boolean {
  const words = text.replace(/["“][^"”]*["”]|`[^`]*`/g, '').trim();
  if (
    /\b(?:don['’]t|do not|never|without|avoid|no need to)\s+(?:\w+\s+){0,3}(?:publish\w*|deploy\w*|go live)\b/i.test(
      words,
    ) ||
    /\b(?:preview only|only (?:a )?preview|keep (?:it|this) private|until I (?:say|approve|confirm))\b/i.test(words)
  )
    return false;
  return words.split(/[.!?;,\n]|\b(?:and then|then|and)\b/i).some(part => {
    const command = stripIntentPrefix(part.trim());
    if (/\b(?:later|eventually|if|after I|once I)\b/i.test(command)) return false;
    return (
      /^(?:put (?:it|this|the app) online|make (?:it|this|the app) (?:public|live))\b/i.test(command) ||
      /^(?:publish|deploy)(?:$|\s+(?:it|this|that)(?:\s|$)|\s+(?:(?:a|an|the|my|our)\s+)?(?:[\w-]+\s+){0,6}(?:app|micro-dapp|dapp|dashboard|tracker|viewer|frontend|preview|version)(?:\s|$))/i.test(
        command,
      )
    );
  });
}

export function requestedAppChange(text: string, revising: boolean, hasAppContext: boolean): boolean {
  const request = text.trim().replace(/^(?:yes|sure|okay|ok)[,!.]?\s+/i, '');
  if (NEGATED_APP_BUILD_RE.test(request)) return false;
  const sliceTarget = (matches: RegExpMatchArray[], idx: number) => {
    const m = matches[idx]!;
    const tail = request.slice((m.index ?? 0) + m[0].length, matches[idx + 1]?.index ?? request.length);
    const end = tail.search(/[.!?;\n]/);
    return { head: m[0], target: end >= 0 ? tail.slice(0, end + 1) : tail };
  };
  const cmdMatches = [...request.matchAll(APP_COMMAND_RE)];
  for (let i = 0; i < cmdMatches.length; i++) {
    const { head, target } = sliceTarget(cmdMatches, i);
    const displayOnly = /\b(?:give|show)\s+me\b/i.test(head);
    if (APP_TARGET_NOUN_RE.test(target) || (!displayOnly && APP_INTERACTIVE_TARGET_RE.test(target))) return true;
    if (
      hasAppContext &&
      !displayOnly &&
      /^\s*(?:me\s+)?(?:one|it|that|this)(?:\s+(?:please|now|(?:for|from|with|using|out\s+of)\b[^.!?]*))?[.!]?$/i.test(
        target.trimEnd(),
      )
    )
      return true;
  }
  const revMatches = [...request.matchAll(APP_REVISION_RE)];
  for (let i = 0; i < revMatches.length; i++) {
    const { target } = sliceTarget(revMatches, i);
    if (APP_TARGET_NOUN_RE.test(target) || (revising && APP_UI_FEATURE_RE.test(target))) return true;
  }
  return false;
}

export function describeAppBuildStatusForResume(status: BackgroundJobStatus, errorMessage?: string): string {
  switch (status) {
    case 'succeeded':
      return 'confirm the app preview is ready';
    case 'queued':
    case 'running':
      return 'confirm the app preview is building';
    case 'waiting_review':
    case 'waiting_permission':
      return 'note that the app build is waiting for a quick decision on the app card';
    case 'waiting_configuration':
      return `state plainly that the app build is paused waiting for server configuration${errorMessage ? ` (${errorMessage})` : ''} before it can continue while keeping saved records intact`;
    case 'failed':
      return `state plainly that the app build failed${errorMessage ? ` (${errorMessage})` : ''} while keeping saved records intact`;
    case 'cancelled':
      return 'state plainly that the app build was cancelled while keeping saved records intact';
    default: {
      const _exhaustive: never = status;
      throw new Error(`Unhandled background job status: ${String(_exhaustive)}`);
    }
  }
}
