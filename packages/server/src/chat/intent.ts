import { sanitizeAttachmentRefs } from '@briand/shared/attachments';
import type { BackgroundJobStatus } from '@briand/shared/background-jobs';
import { isRecord } from '@briand/shared/record-schema';
import { JobExecutionError } from '../background-job-runner.js';
import { knownTimeZone } from '../record-repair.js';
import {
  appRevisionAddClause,
  appViewCreateClause,
  isAppFeatureAddition,
  isNegatedSaveClause,
  isSelfAdviceQuestion,
  splitRequestClauses,
  stripSavePrefix,
} from '../record-requests.js';
import type { BackgroundChatInput } from './types.js';

const PERSONAL_OR_RECORD_CUE_PATTERN =
  /\b(i|i['’]m|i['’]ve|i['’]d|i['’]ll|my|mine|myself|we|we['’]re|our|ours|us|about me|for me|know me|call me|remember|recall|remind|saved|save|store|keep|track|log|add|update|edit|change|delete|remove|forget|record|records|list|watchlist|stock|stocks|portfolio|holding|holdings|budget|expense|expenses|bill|bills|calendar|schedule|event|events|meeting|meetings|appointment|note|notes|task|tasks|todo|habit|goal|goals|profile|preference|preferences|app|preview|publish|inbox|wallet|enbox|dwn|connector|file|files|attachment|chart|graph|csv|pdf|image|picture|photo|draw|generate|create|build|analyze|analyse|compare|plan|design|calculate|debug|code|script|catalog|catalogue|cataloging|cataloguing|collection|collections|schema|benchmark|benchmarks|hardware|dataset|inventory|database|yesterday|tomorrow|tonight|today|this week|last week|next week|last month|next month)\b/i;

const DEEP_REASONING_CUE_PATTERN =
  /\b(analyze|analyse|compare|contrast|plan|design|architect|calculate|compute|prove|derive|debug|diagnose|refactor|optimize|code|script|algorithm|strategy|tradeoff|trade-off|step by step|in detail|thoroughly|summarize|review|audit|build|create|save|track|update|delete|chart|csv|budget|portfolio|watchlist)\b/i;

const LIVE_OR_WEB_CUE_PATTERN =
  /\b(weather|forecast|temperature|rain|snow|storm|wind|humidity|air quality|news|headlines?|score|scores|standings|price|prices|quote|market|crypto|exchange rate|traffic|flight|flights|open now|hours|latest|recent|recently|current|currently|live|right now|breaking|who won|what happened|release|version|search|look up|lookup|google|browse|web|website|url)\b|https?:\/\//i;

/** True when a short turn is plain general knowledge/chitchat that doesn't need
 * pre-inference DWN memory/purge scans (tools stay attached). */
export function isSimpleGeneralTurn(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 280) return false;
  return !PERSONAL_OR_RECORD_CUE_PATTERN.test(trimmed);
}

/** True when a request likely depends on live/current public web information or URLs,
 * so reasoning stays enabled for reliable automatic tool calling. */
export function needsLiveWebLookup(text: string): boolean {
  return LIVE_OR_WEB_CUE_PATTERN.test(text.trim());
}

/** True when a turn asks for multi-step analysis, coding, math, or structured work
 * that benefits from hidden reasoning tokens rather than lowest-latency phrasing. */
export function needsDeepReasoning(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length > 300) return true;
  return DEEP_REASONING_CUE_PATTERN.test(trimmed);
}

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
  if (value.voiceMode !== undefined && typeof value.voiceMode !== 'boolean')
    throw new JobExecutionError('INVALID_CHAT', 'Voice mode must be a boolean.', false);
  if (value.quickCapture !== undefined && typeof value.quickCapture !== 'boolean')
    throw new JobExecutionError('INVALID_CHAT', 'Quick capture flag must be a boolean.', false);
  if (value.voiceDump !== undefined && typeof value.voiceDump !== 'boolean')
    throw new JobExecutionError('INVALID_CHAT', 'Voice dump flag must be a boolean.', false);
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

/** Tool-generated publication flags only act on an affirmative request in
 * this turn. The explicit Publish button remains available from any preview. */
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
    const command = part
      .trim()
      .replace(
        /^(?:(?:please|also|now)\s+)*(?:(?:can|could|would|will) you(?: please)?\s+|I (?:want|need|would like) you to\s+)?/i,
        '',
      );
    if (/\b(?:later|eventually|if|after I|once I)\b/i.test(command)) return false;
    if (/^(?:put (?:it|this|the app) online|make (?:it|this|the app) (?:public|live))\b/i.test(command)) return true;
    return /^(?:publish|deploy)(?:$|\s+(?:it|this|that)(?:\s|$)|\s+(?:(?:a|an|the|my|our)\s+)?(?:[\w-]+\s+){0,6}(?:app|micro-dapp|dapp|dashboard|tracker|viewer|frontend|preview|version)(?:\s|$))/i.test(
      command,
    );
  });
}

const APP_TARGET_NOUN_PAT =
  '(?:app|apps|dapp|dapps|micro-dapp|micro-dapps|microapp|microapps|mini-app|mini\\s+app|web\\s+app|webapp|dashboard|dashboards|tracker|trackers|viewer|viewers|website|websites|application|applications|tool|tools|kanban|board|boards|workspace|workspaces|interface|interfaces|portal|portals|ui|uis)';
const APP_INTERACTIVE_TARGET_PAT =
  '(?:(?:interactive|live|personal|custom|standalone|web)\\s+(?:[\\w-]+\\s+){0,2}(?:maps?|calendars?|agendas?|planners?|explorers?|visualizers?|managers?|gallery|galleries|organizers?|showcases?|schedules?|itinerary|itineraries)|explorers?|visualizers?|gallery|galleries|showcases?)';
const APP_TARGET_NOUN_RE = new RegExp(`\\b${APP_TARGET_NOUN_PAT}\\b`, 'i');
const APP_INTERACTIVE_TARGET_RE = new RegExp(`\\b${APP_INTERACTIVE_TARGET_PAT}\\b`, 'i');
const NEGATED_APP_BUILD_RE = new RegExp(
  `\\b(?:do not|don['’]t|never|without|avoid)\\s+(?:\\w+\\s+){0,2}(?:build\\w*|creat\\w*|mak\\w*|generat\\w*)\\s+(?:(?:me|us)\\s+)?(?:(?:a|an|the|any|another|new|my|our)\\s+)?(?:(?:[\\w-]+\\s+){0,2}${APP_TARGET_NOUN_PAT}|${APP_INTERACTIVE_TARGET_PAT}|(?:one|anything)(?=\\s*(?:$|[.!?,;]|for\\b|yet\\b|now\\b|please\\b))|it(?=\\s*(?:$|[.!?,;]|yet\\b|now\\b|please\\b)))\\b`,
  'i',
);
const APP_COMMAND_RE =
  /(?:^|[.!?;,]\s*|\b(?:and|then)\s+)(?:please\s+)?(?:(?:could|can|will|would)\s+(?:you|we)(?:\s+please)?\s+|I\s+(?:want|need|would\s+like)\s+(?:you\s+)?to\s+|(?:let['’]s|we\s+should)\s+)?(?:make|build|create|generate|design|turn|convert|craft|spin\s+up|put\s+together|give me|show me|I(?:['’]d like| want| need| would like))\b/gi;

export function requestedAppChange(text: string, revising: boolean, hasAppContext: boolean): boolean {
  const request = text.trim().replace(/^(?:yes|sure|okay|ok)[,!.]?\s+/i, '');
  if (NEGATED_APP_BUILD_RE.test(request)) return false;
  const matches = [...request.matchAll(APP_COMMAND_RE)];
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i]!;
    const start = (match.index ?? 0) + match[0].length;
    const nextStart = matches[i + 1]?.index ?? request.length;
    const rawTail = request.slice(start, nextStart);
    const sentenceEnd = rawTail.search(/[.!?;\n]/);
    const target = sentenceEnd >= 0 ? rawTail.slice(0, sentenceEnd + 1) : rawTail;
    const isDisplayOnlyCommand = /\b(?:give|show)\s+me\b/i.test(match[0]);
    if (APP_TARGET_NOUN_RE.test(target)) return true;
    if (!isDisplayOnlyCommand && APP_INTERACTIVE_TARGET_RE.test(target)) return true;
    if (
      hasAppContext &&
      !isDisplayOnlyCommand &&
      /^\s*(?:me\s+)?(?:one|it|that|this)(?:\s+(?:please|now|(?:for|from|with|using|out\s+of)\b[^.!?]*))?[.!]?$/i.test(
        target.trimEnd(),
      )
    )
      return true;
  }
  return (
    revising &&
    /^(?:please\s+)?(?:(?:can|could|would|will)\s+(?:you|we)(?:\s+please)?\s+|i(?:['’]d|\s+would)?\s+(?:like|want|need)(?:\s+(?:for\s+)?you)?\s+to\s+|(?:let['’]s|we\s+should)\s+)?(?:revise|update|edit|redesign|improve|add|remove|change|fix|switch|tweak|polish|adjust|move|rename|hide|enable|disable)\b/i.test(
      request,
    )
  );
}

const EXPLICIT_RECORD_SAVE_VERB_RE =
  /^(?:save|remember|record|log|store|bookmark|catalog(?:ue)?)\b(?!\s+(?:the\s+|this\s+|that\s+|my\s+|our\s+)?(?:app|apps|dapp|dapps|micro-?apps?|micro-?dapps?|changes?|edits?|preview|version)\b)/i;
const COLLECTION_ADD_TARGET_RE =
  /\b(?:to|in|into|on|under)\s+(?:my|the|our)\s+(?:[\w-]+\s+){0,2}(?:watchlist|watchlists|calendar|events?|places?|bookmarks?|notes?|tasks?|todos?|to-dos?|reminders?|expenses?|receipts?|recipes?|contacts?|goals?|habits?|portfolio|holdings?|positions?|accounts?|collection|collections|wallet|dwn)\b(?!\s+(?:app|apps|dapp|dapps|micro-?apps?|micro-?dapps?|dashboard|tracker|viewer|website|workspace|interface|portal|preview|ui)\b)/i;
const BUILD_SAVE_NON_APP_ACTION_RE =
  /^(?:(?:add|track|watch|keep\s+track(?:\s+of)?|schedule)\b|(?!follow\s+up\b)follow\s+(?:this|that|these|those|them|the\s+(?:stock|ticker|company|companies))\b|put\s+(?:this|that|these|those|it|them|\S+(?:\s+\S+){0,5}\s+(?:in|into|on|under|to)\s+(?:my|the)\b)|(?:create|make)\s+(?:me\s+|us\s+)?(?:(?:a|an|some|the|my|\d+)\s+)?(?:\w+\s+){0,2}(?:event|events|task|tasks|todo|todos|to-do|to-dos|reminder|reminders|note|notes|bookmark|bookmarks|expense|expenses|watchlist|watchlists|entry|entries|record|records|holdings?|positions?)\b(?!\s+(?:app|apps|dapp|dapps|dashboard|tracker|board|website|tool|viewer|workspace|explorer|visualizer|portal|ui|interface)\b))/i;

/**
 * Returns true only when the user explicitly requested saving new records in this turn
 * alongside an app build or revision — separate from ordinary app creation ("Create an
 * interactive calendar from my saved events.") and app revisions ("Add a dark mode toggle
 * to my Events app.").
 */
export function requiresFreshRecordSaveForBuild(text: string, isRevision: boolean): boolean {
  if (isSelfAdviceQuestion(text)) return false;
  for (const clause of splitRequestClauses(text)) {
    if (isNegatedSaveClause(clause)) continue;
    const action = stripSavePrefix(clause);
    if (!action) continue;
    if (EXPLICIT_RECORD_SAVE_VERB_RE.test(action)) return true;
    if (appRevisionAddClause.test(action) || appViewCreateClause.test(action) || isAppFeatureAddition(action, text))
      continue;
    // Evaluate collection-targeted record additions (e.g. "Add the new conference to my calendar")
    // BEFORE generic revision detection, while keeping appRevisionAddClause exclusions above intact.
    if (/^add\b/i.test(action) && COLLECTION_ADD_TARGET_RE.test(action)) return true;
    if (requestedAppChange(clause, isRevision, false)) continue;
    if (isRevision && /^add\b/i.test(action)) continue;
    if (BUILD_SAVE_NON_APP_ACTION_RE.test(action)) return true;
  }
  return false;
}

const APP_INTENT_ARCHETYPES: ReadonlyArray<readonly [string, RegExp]> = [
  [
    'calendar',
    /\b(?:calendar|calendars|agenda|agendas|schedule|schedules|timeline|timelines|itinerary|itineraries)\b/i,
  ],
  ['map', /\b(?:map|maps|pins?|geo|leaflet|locations?\s+map|venue\s+map)\b/i],
  [
    'analytics',
    /\b(?:chart|charts|analytics|stats|statistics|breakdown|metrics|insights|report|reports|graph|graphs)\b/i,
  ],
  ['kanban', /\b(?:kanban|board|boards|columns?)\b/i],
  ['table', /\b(?:table|tables|spreadsheet|grid|ledger|log)\b/i],
  ['gallery', /\b(?:gallery|cards?|showcase|catalog|catalogue|photos?|album)\b/i],
  ['budget', /\b(?:budget|spending|cash\s*flow|net\s*worth|calculator|forecast)\b/i],
  ['checklist', /\b(?:checklist|todo|to-do|habit|habits)\b/i],
];

const APP_INTENT_STOPWORDS = new Set([
  'a',
  'an',
  'the',
  'my',
  'our',
  'your',
  'this',
  'that',
  'these',
  'those',
  'it',
  'them',
  'for',
  'from',
  'with',
  'using',
  'into',
  'onto',
  'over',
  'of',
  'to',
  'in',
  'on',
  'at',
  'by',
  'as',
  'and',
  'or',
  'but',
  'build',
  'create',
  'make',
  'generate',
  'design',
  'turn',
  'convert',
  'craft',
  'show',
  'give',
  'please',
  'again',
  'also',
  'app',
  'apps',
  'dapp',
  'dapps',
  'microapp',
  'microdapp',
  'webapp',
  'application',
  'tool',
  'viewer',
  'view',
  'explorer',
  'tracker',
  'dashboard',
  'workspace',
  'interface',
  'portal',
  'ui',
  'website',
  'organizer',
  'manager',
  'planner',
  'interactive',
  'live',
  'custom',
  'standalone',
  'web',
  'new',
  'simple',
  'clean',
  'modern',
  'nice',
  'saved',
  'existing',
  'stored',
  'current',
  'data',
  'record',
  'records',
  'collection',
  'collections',
  'item',
  'items',
  'event',
  'events',
  'place',
  'places',
  'bookmark',
  'bookmarks',
  'note',
  'notes',
  'task',
  'tasks',
  'stock',
  'stocks',
  'expense',
  'expenses',
  'recipe',
  'recipes',
  'goal',
  'goals',
  'contact',
  'contacts',
  'file',
  'files',
  'receipt',
  'receipts',
]);

const APP_ARCHETYPE_WORDS = new Set([
  'calendar',
  'calendars',
  'agenda',
  'agendas',
  'schedule',
  'schedules',
  'timeline',
  'timelines',
  'itinerary',
  'itineraries',
  'map',
  'maps',
  'pin',
  'pins',
  'geo',
  'leaflet',
  'chart',
  'charts',
  'analytics',
  'stats',
  'statistics',
  'breakdown',
  'metrics',
  'insights',
  'report',
  'reports',
  'graph',
  'graphs',
  'kanban',
  'board',
  'boards',
  'column',
  'columns',
  'table',
  'tables',
  'spreadsheet',
  'grid',
  'ledger',
  'log',
  'gallery',
  'card',
  'cards',
  'showcase',
  'catalog',
  'catalogue',
  'photo',
  'photos',
  'album',
  'budget',
  'spending',
  'calculator',
  'forecast',
  'checklist',
  'todo',
  'habit',
  'habits',
]);

function extractAppArchetypes(text: string): Set<string> {
  const kinds = new Set<string>();
  for (const [kind, re] of APP_INTENT_ARCHETYPES) {
    if (re.test(text)) kinds.add(kind);
  }
  return kinds;
}

function extractIntentTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(token => token.length >= 2 && !APP_INTENT_STOPWORDS.has(token)),
  );
}

const MULTIPLE_APPS_REQUEST_RE =
  /\b(?:two|three|four|2|3|4|multiple|several|both|separate|distinct|different|another|second)\s+(?:[\w-]+\s+){0,3}(?:apps?|dapps?|micro-?apps?|micro-?dapps?|calendars?|maps?|dashboards?|trackers?|views?|boards?|tools?|workspaces?)\b|\b(?:and\s+(?:a|an)\s+(?:separate|second|different|distinct|another)\b)/i;

const ROUTINE_EXISTING_PREP_REF_RE =
  /\b(?:of|from|about|in|inside|on)\s+(?:my|the|this|that|today['’]s|yesterday['’]s|this\s+week['’]s|last\s+week['’]s|latest|last|recent|previous|current|existing)\s+(?:(?:hourly|daily|weekly|biweekly|weekday|morning|evening|nightly|scheduled|recurring|proactive)\s+){0,2}(?:briefing|briefings|brief|briefs|digest|digests|routine|routines|watch|watcher|alert|check-?in)\b/gi;

const ROUTINE_ONE_TIME_RE =
  /\b(?:one[- ]time|once[- ]off|one[- ]off|just\s+once|just\s+this\s+once|only\s+once|this\s+time\s+only|for\s+today\s+only|for\s+now\s+only|not\s+(?:a\s+)?recurring|don['’]t\s+(?:make\s+(?:it|this)\s+)?recur(?:ring)?)\b/i;

const ROUTINE_CONVERSATIONAL_FILLER_RE =
  /^(?:(?:hey|hi|hello|briand|wait|actually|also|so|btw|by\s+the\s+way|quick\s+question|one\s+question|question|fyi)\s*[:,—–-]?\s*)+/i;

const ROUTINE_SENTENCE_SPLIT_RE = /(?:[.!?;]+(?:\s+|$)|\n+)/;

const ROUTINE_SUBJECT_NOUN_PAT =
  '(?:routine|routines|briefing|briefings|brief|briefs|digest|digests|watch|watcher|watchers|monitor|monitors|alert|alerts|check-?in|check-?ins|reminder|reminders)';

const ROUTINE_SENTENCE_NON_MUTATION_RE = new RegExp(
  '^(?:' +
    '(?:what|how|why|which)\\b|' +
    "(?:when|where|who)(?:['’]s|\\s+(?:is|are|was|were|did|do|does|will|would|can|could|should|have|has|might|to))\\b|" +
    '(?:did|does|is|are|was|were|has)\\b|' +
    '(?:do|have|had)\\s+(?:i|we|you|they|he|she|it|my|our|the|this|that|these|those|any|all|routines?|briefings?|digests?|watches?|alerts?)\\b|' +
    '(?:can|could|should|would|will|may|might)\\s+(?:i|my|our|the|this|that|a|an|it|they|there|pausing|unpausing|resuming|disabling|enabling|updating|changing|editing|modifying|rescheduling|renaming|deleting|removing|canceling|cancelling|creating|setting\\s+up|stopping|muting|snoozing)\\b|' +
    'even\\b|' +
    "(?:suppose|supposing|assuming|imagine|hypothetically|let['’]s\\s+say|say\\s+i)\\b|" +
    "(?:(?:i['’]m|i\\s+am)\\s+)?(?:just\\s+)?(?:checking|asking|wondering|curious|unsure|not\\s+sure|thinking\\s+about|considering)\\b|" +
    'i\\s+(?:wonder|was\\s+wondering|have\\s+a\\s+question)\\b|' +
    '(?:explain|describe|clarify|walk\\s+me\\s+through|teach\\s+me|guide\\s+me|help\\s+me\\s+understand|know|understand|learn|ask|recommend|suggest|advise)\\b|' +
    'show\\s+(?:me\\s+)?how\\b|' +
    `(?:check|verify|confirm|see)\\s+(?:when|what|why|how|where|which|the\\s+status\\s+of|(?:if|whether)\\s+(?:i|we|you|(?:my|our|the|this|that)\\s+(?:[\\w'’-]+\\s+){0,2}${ROUTINE_SUBJECT_NOUN_PAT}))\\b|` +
    `tell\\s+me\\s+(?:about|how|why|what|where|which|whether|(?:if|when)\\s+(?:i|we)\\b|(?:if|when)\\s+(?:my|our|the|this|that)\\s+(?:[\\w'’-]+\\s+){0,2}${ROUTINE_SUBJECT_NOUN_PAT}\\b)|` +
    `let\\s+me\\s+know\\s+(?:about|how|why|what|where|which|whether|(?:if|when)\\s+(?:i|we)\\b|(?:if|when)\\s+(?:my|our|the|this|that)\\s+(?:[\\w'’-]+\\s+){0,2}${ROUTINE_SUBJECT_NOUN_PAT}\\b)` +
    ')',
  'i',
);

const ROUTINE_READ_EXISTING_CLAUSE_RE =
  /^(?:(?:if|in\s+case|before\s+i|once\s+i|after\s+i|unless\s+i|whenever\s+i)\b|(?:show|read|view|open|list|get|fetch|pull(?:\s+up)?|display|quote|print|dump|inspect)\b|see\s+(?:my|the|this|that|today['’]s|yesterday['’]s|latest|last)\b|(?:check|verify|confirm|summarize|recap|review)\s+(?:on\s+)?(?:my|the|this|that|today['’]s|yesterday['’]s|this\s+week['’]s|last\s+week['’]s|latest|last|recent)\s+(?:(?:hourly|daily|weekly|biweekly|weekday|morning|evening|nightly|scheduled|recurring)\s+)?(?:briefing|briefings|brief|briefs|digest|digests|routine|routines|watch|watcher|alert|check-?in)\b|(?:give|show|send|make|write|create|generate)\s+(?:me\s+)?(?:(?:a|an|the)\s+)?(?:(?:brief|short|quick|one[- ]time|once[- ]off|one[- ]off)\s+)?(?:summary|recap|overview|highlights?|notes?|contents?|details?)\s+(?:of|from|about|on)\s+(?:my|the|this|that|today['’]s|yesterday['’]s|this\s+week['’]s|last\s+week['’]s|latest|last|recent)\b|(?:give|show|send)\s+(?:me\s+)?(?:today['’]s|yesterday['’]s|this\s+week['’]s|last\s+week['’]s|the\s+latest|the\s+last|my)\s+(?:(?:hourly|daily|weekly|biweekly|weekday|morning|evening|nightly)\s+)?(?:briefing|brief|digest|summary|report|update|recap)\b)/i;

const ROUTINE_SAVE_TO_NOTE_RE =
  /^(?:save|add|copy|export|send)\s+(?:my|the|this|that|today['’]s|latest|last)\s+.+\b(?:to|in|into|as)\s+(?:(?:my|a|an|the)\s+)?(?:note|notes|notebook|page|doc|document|file|pdf|email|markdown)\b/i;

const ROUTINE_TARGET_NOUN_RE =
  /\b(?:routine|routines|briefing|briefings|digest|digests|watcher|watchers|monitor|monitors|alert|alerts|check-?in|check-?ins|(?<!\bto\s+)watch(?!\s+(?:list|party|time|history|later)\b)|recurring\s+reminders?|scheduled\s+(?:checks?|briefs?|briefings?|summar(?:y|ies)|reports?|updates?|tasks?|reminders?)|(?:daily|weekly|hourly|biweekly|weekday|morning|evening|nightly|proactive|regular|recurring)\s+(?:brief|briefs|summar(?:y|ies)|reports?|updates?|checks?|reminders?)|(?:my|the|new)\s+briefs?(?!\s+(?:summary|summaries|note|notes|overview|recap|explanation|description|answer|response|reply|message|email|intro|introduction|look|history|bio)\b))\b/i;

const ROUTINE_CREATE_VERB_RE =
  /\b(?:create|set\s+up|setup|add|make|(?<!\b(?:my|our|your|the|this|that|its|a|an|briefing|routine|digest|watch|alert|daily|weekly|hourly|morning|evening|weekday)\s+)schedule|save|configure|enable|start|turn\s+on|activate|register)\b/i;

const ROUTINE_STRICT_CREATE_VERB_RE =
  /\b(?:create|set\s+up|setup|(?<!\b(?:my|our|your|the|this|that|its|a|an|briefing|routine|digest|watch|alert|daily|weekly|hourly|morning|evening|weekday)\s+)schedule|configure|register|start|enable|turn\s+on|activate)\b/i;

const ROUTINE_CREATE_NEW_CLAUSE_RE =
  /\b(?:create|set\s+up|setup|make|add|start|register|schedule)\s+(?:me\s+)?(?:a|an)\s+(?:(?:new|another|separate|second|additional)\s+)?(?:(?:hourly|daily|weekly|biweekly|weekday|morning|evening|nightly|scheduled|recurring|proactive)\s+){0,2}(?:routine|routines|briefing|briefings|brief|briefs|digest|digests|watch|watcher|monitor|alert|check-?in|reminder)\b|\b(?:a|an)\s+(?:new|another|separate|second|additional)\s+(?:(?:hourly|daily|weekly|biweekly|weekday|morning|evening|nightly|scheduled|recurring|proactive)\s+){0,2}(?:routine|routines|briefing|briefings|brief|briefs|digest|digests|watch|watcher|monitor|alert|check-?in|reminder)\b/i;

const ROUTINE_STRICT_UPDATE_VERB_RE =
  /\b(?:(?<!\b(?:a|an|the|my|our|your|this|that|daily|weekly|hourly|biweekly|weekday|morning|evening|nightly|proactive|scheduled|regular|recurring|brief|short|quick|status|latest|last|new)\s+)update|edit|change|modify|adjust|reschedule|move|rename|switch|pause|unpause|resume|disable|turn\s+off|toggle|snooze|stop|mute|unmute|reconfigure)\b/i;

const ROUTINE_DEFINITE_UPDATE_VERB_RE = /\b(?:enable|turn\s+on|configure|set(?!\s+up\b))\b/i;

const ROUTINE_DEFINITE_TARGET_REF_RE =
  /\b(?:my|our|the|this|that|its|existing|current)\s+(?:[\w'’-]+\s+){0,3}(?:routine|routines|briefing|briefings|brief|briefs|digest|digests|watch|watcher|watchers|monitor|monitors|alert|alerts|check-?in|check-?ins|cadence|schedule|reminder|reminders)\b/i;

const ROUTINE_LIFECYCLE_UPDATE_VERB_RE =
  /\b(?:pause|unpause|resume|disable|snooze|reschedule|mute|unmute|turn\s+off)\b/i;

const ROUTINE_UPDATE_TARGET_RE =
  /\b(?:routine|routines|briefing|briefings|digest|digests|watch|watcher|watchers|monitor|monitors|alert|alerts|check-?in|check-?ins|cadence|(?:daily|weekly|hourly|biweekly|weekday|morning|evening|nightly|scheduled|recurring|proactive)\s+(?:brief|briefs|reminder|reminders|summary|summaries|report|reports|update|updates|check|checks|schedule)|(?:routine|briefing|digest|watch|alert)\s+schedule|(?:my|the)\s+briefs?(?!\s+(?:summary|summaries|note|notes|overview|recap|explanation|description|answer|response|reply|message|email|intro|introduction|look|history|bio)\b))\b/i;

const ROUTINE_INTERVAL_CADENCE_RE =
  /\b(?:(?:every|each)\s+(?:other\s+)?(?:hour|morning|evening|night|day|weekday|weekdays|weekend|weekends|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thurs|fri|sat|sun|\d+\s*(?:hours?|hrs?|days?|weeks?|months?))|on\s+(?:weekdays|weekends|mondays|tuesdays|wednesdays|thursdays|fridays|saturdays|sundays)|(?:once|twice|\d+\s+times)\s+(?:a|an|per)\s+(?:hour|day|week|weekday|month)|(?:daily|weekly|hourly|biweekly|monthly|weekdays?|nightly)\s+at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b/i;

// Adverbial cadence words ("remind me to take my medication daily", "brief me daily on...", "watch flights daily").
// Excludes adjectival determiner+cadence+noun references such as "my weekly briefing" or "the daily news".
const ROUTINE_ADVERBIAL_CADENCE_RE =
  /(?<!\b(?:my|our|your|the|this|that|a|an|today['’]s|yesterday['’]s|latest|last|recent|previous|current|existing|one[- ]time)\s+)\b(?:hourly|daily|weekly|biweekly|monthly|nightly)\b(?=\s*(?:$|[,.;:!?]|at\s+\d|around\s+\d|before\s+|after\s+|on\s+|about\s+|for\s+|to\s+|in\s+the\s+|when\s+|if\s+|and\s+|or\s+|so\s+|please\b))/i;

const PURE_CADENCE_CLAUSE_RE =
  /^(?:(?:every|each)\s+(?:other\s+)?(?:hour|morning|evening|night|day|weekday|weekdays|weekend|weekends|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thurs|fri|sat|sun|\d+\s*(?:hours?|hrs?|days?|weeks?|months?))|on\s+(?:weekdays|weekends|mondays|tuesdays|wednesdays|thursdays|fridays|saturdays|sundays)|(?:once|twice|\d+\s+times)\s+(?:a|an|per)\s+(?:hour|day|week|weekday|month)|hourly|daily|weekly|biweekly|monthly|nightly|weekdays?)(?:\s+(?:at|around|before|after)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?$/i;

const ROUTINE_CADENCE_ACTION_RE =
  /\b(?:brief|check|review|summarize|summary|digest|report|update|alert|notify|ping|tell|let\s+me\s+know|remind|watch|monitor|scan|look\s+for|track|send|give|post|run|recap)\b/i;

const ROUTINE_PROACTIVE_PHRASE_RE =
  /\b(?:(?:send|give)\s+me\s+(?:a|an)\s+(?:daily|weekly|hourly|biweekly|weekday|morning|evening|nightly|proactive|scheduled|regular|recurring)\s+(?:brief|briefing|digest|summary|update|report|alert|recap|check-?in))\b/i;

const ROUTINE_IMPERATIVE_WATCH_RE =
  /^(?:watch\b(?!\s+(?:this|that|the|a|an|my)?\s*(?:video|movie|film|show|episode|clip|stream|youtube|lecture|talk|recording)\b)|monitor\b|keep\s+an?\s+eye\s+on\b|alert\s+me\b|notify\s+me\b|ping\s+me\b|warn\s+me\b|(?:let\s+me\s+know|tell\s+me)\s+(?:when|if|whenever|every|each|daily|weekly|hourly|on\s+weekdays)\b)/i;

const ROUTINE_NEGATED_CREATE_RE =
  /\b(?:don['’]t|do not|never|without|avoid|no need to)\s+(?:\w+\s+){0,3}(?:create|set\s+up|setup|add|make|save|schedule|enable|start|configure|register|turn\s+on|activate)\s+(?:\w+\s+){0,3}(?:routine|briefing|brief|digest|watch|watcher|monitor|alert|reminder|schedule)\b/i;

const ROUTINE_NEGATED_UPDATE_RE =
  /\b(?:don['’]t|do not|never|without|avoid|no need to)\s+(?:\w+\s+){0,3}(?:update|edit|change|modify|adjust|reschedule|move|rename|pause|resume|disable|enable|turn\s+off|turn\s+on|toggle|snooze|stop|run)\s+(?:\w+\s+){0,3}(?:routine|briefing|brief|digest|watch|watcher|monitor|alert|reminder|schedule)\b/i;

const ROUTINE_DELETE_VERB_RE =
  /\b(?:delete|remove|cancel|clear|drop|erase|destroy|get\s+rid\s+of|trash|unsubscribe\s+from)\b/i;

function normalizeRoutineExclusionText(text: string): string {
  return text.trim().replace(ROUTINE_CONVERSATIONAL_FILLER_RE, '').trim();
}

function isRoutineNonMutationSentence(sentence: string): boolean {
  const normalizedRaw = normalizeRoutineExclusionText(sentence);
  if (!normalizedRaw) return true;
  if (ROUTINE_SENTENCE_NON_MUTATION_RE.test(normalizedRaw)) return true;
  const normalizedStripped = normalizeRoutineExclusionText(stripSavePrefix(normalizedRaw));
  return Boolean(normalizedStripped && ROUTINE_SENTENCE_NON_MUTATION_RE.test(normalizedStripped));
}

function isRoutineNonMutationClause(action: string): boolean {
  const normalized = normalizeRoutineExclusionText(action);
  if (!normalized) return true;
  return ROUTINE_SENTENCE_NON_MUTATION_RE.test(normalized) || ROUTINE_READ_EXISTING_CLAUSE_RE.test(normalized);
}

function matchesRoutineUpdateClause(action: string): boolean {
  if (ROUTINE_ONE_TIME_RE.test(action)) return false;
  if (ROUTINE_CREATE_NEW_CLAUSE_RE.test(action)) return false;
  if (ROUTINE_STRICT_UPDATE_VERB_RE.test(action) && ROUTINE_UPDATE_TARGET_RE.test(action)) return true;
  if (
    ROUTINE_DEFINITE_UPDATE_VERB_RE.test(action) &&
    ROUTINE_DEFINITE_TARGET_REF_RE.test(action) &&
    ROUTINE_UPDATE_TARGET_RE.test(action)
  ) {
    return true;
  }
  if (ROUTINE_LIFECYCLE_UPDATE_VERB_RE.test(action) && /\breminders?\b/i.test(action)) return true;
  return false;
}

/**
 * Returns true only when the user's own turn text explicitly asks to create (when `updating` is false)
 * or update/pause/resume (when `updating` is true) a proactive recurring routine, briefing, or watch.
 * Rejects read-only queries, questions, hypotheticals, explanatory requests, one-time summaries,
 * and prompt-injected tool calls.
 */
export function requestedRoutineSave(text: string, updating: boolean): boolean {
  const unquoted = text.replace(/["“][^"”]*["”]|`[^`]*`/g, '').trim();
  if (!unquoted || isSelfAdviceQuestion(unquoted)) return false;
  if (!updating && ROUTINE_NEGATED_CREATE_RE.test(unquoted)) return false;
  if (updating && ROUTINE_NEGATED_UPDATE_RE.test(unquoted)) return false;

  const hasOneTimeCue = ROUTINE_ONE_TIME_RE.test(unquoted);
  const sentences = unquoted
    .split(ROUTINE_SENTENCE_SPLIT_RE)
    .map(part => part.trim())
    .filter(Boolean);

  for (const sentence of sentences) {
    if (isRoutineNonMutationSentence(sentence)) continue;
    const clauses = splitRequestClauses(sentence);

    for (let i = 0; i < clauses.length; i += 1) {
      const clause = clauses[i];
      if (isNegatedSaveClause(clause)) continue;
      const action = stripSavePrefix(clause);
      if (!action) continue;

      // Always exclude one-time, read-only, interrogative, hypothetical, and explanatory clauses
      // BEFORE evaluating either update or create mutation intent.
      if (ROUTINE_ONE_TIME_RE.test(action)) continue;
      if (isRoutineNonMutationClause(action)) continue;
      if (ROUTINE_SAVE_TO_NOTE_RE.test(action)) continue;

      if (updating) {
        if (matchesRoutineUpdateClause(action)) return true;
        continue;
      }

      const targetCandidate = action.replace(ROUTINE_EXISTING_PREP_REF_RE, '').trim();
      if (hasOneTimeCue) {
        if (ROUTINE_STRICT_CREATE_VERB_RE.test(targetCandidate) && ROUTINE_TARGET_NOUN_RE.test(targetCandidate)) {
          return true;
        }
        continue;
      }

      if (ROUTINE_CREATE_VERB_RE.test(targetCandidate) && ROUTINE_TARGET_NOUN_RE.test(targetCandidate)) return true;
      if (ROUTINE_PROACTIVE_PHRASE_RE.test(action)) return true;
      if (ROUTINE_IMPERATIVE_WATCH_RE.test(action)) return true;

      const hasCadence = ROUTINE_INTERVAL_CADENCE_RE.test(action) || ROUTINE_ADVERBIAL_CADENCE_RE.test(action);
      if (hasCadence) {
        if (ROUTINE_CADENCE_ACTION_RE.test(action)) return true;
        const nextClause = clauses[i + 1];
        if (
          nextClause &&
          !isNegatedSaveClause(nextClause) &&
          !ROUTINE_ONE_TIME_RE.test(nextClause) &&
          !isRoutineNonMutationClause(stripSavePrefix(nextClause)) &&
          PURE_CADENCE_CLAUSE_RE.test(action) &&
          ROUTINE_CADENCE_ACTION_RE.test(nextClause)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Returns true only when the user's own turn text explicitly asks to delete or remove a routine,
 * briefing, watch, or scheduled alert.
 */
export function requestedRoutineDelete(text: string): boolean {
  const unquoted = text.replace(/["“][^"”]*["”]|`[^`]*`/g, '').trim();
  if (!unquoted || isSelfAdviceQuestion(unquoted)) return false;
  if (
    /\b(?:don['’]t|do not|never|without|avoid|no need to)\s+(?:\w+\s+){0,3}(?:delete|remove|cancel|clear|drop)\s+(?:\w+\s+){0,3}(?:routine|briefing|brief|digest|watch|alert|schedule)\b/i.test(
      unquoted,
    )
  ) {
    return false;
  }
  const sentences = unquoted
    .split(ROUTINE_SENTENCE_SPLIT_RE)
    .map(part => part.trim())
    .filter(Boolean);
  for (const sentence of sentences) {
    if (isRoutineNonMutationSentence(sentence)) continue;
    for (const clause of splitRequestClauses(sentence)) {
      if (isNegatedSaveClause(clause)) continue;
      const action = stripSavePrefix(clause);
      if (!action || isRoutineNonMutationClause(action)) continue;
      if (ROUTINE_DELETE_VERB_RE.test(action) && ROUTINE_TARGET_NOUN_RE.test(action)) return true;
    }
  }
  return false;
}

const NOTEBOOK_TARGET_RE =
  /\b(?:note|notes|notebook|notebooks|notesd|page|pages|journal|memo|memos|markdown|doc|document|draft|scratchpad|outline|summary\s+page)\b/i;

const NOTEBOOK_WRITE_ACTION_RE =
  /\b(?:write|save|create|add|append|put|jot|draft|log|keep|record|store|capture|take\s+notes?|make\s+(?:a|an|me\s+a|new)?\s*(?:note|page|memo|journal|doc|markdown|draft)|update|edit|replace|overwrite|rewrite|revise|reformat|reorganize|clean\s+up|fix|change|modify|clear)\b/i;

const NOTEBOOK_REPLACE_ACTION_RE =
  /\b(?:replace|overwrite|rewrite|redo|reformat|reorganize|clean\s+up|clear|wipe|reset|edit|update|revise|fix|change|modify)\b/i;

/**
 * Returns true only when the user's own turn text explicitly asks to create, append to,
 * or update a notebook page. Prevents indirect prompt injection from writing or overwriting pages.
 */
export function requestedNotebookWrite(text: string, mode: 'create' | 'append' | 'replace'): boolean {
  const unquoted = text.replace(/["“][^"”]*["”]|`[^`]*`/g, '').trim();
  if (!unquoted || isSelfAdviceQuestion(unquoted)) return false;
  if (
    /\b(?:don['’]t|do not|never|without|avoid|no need to)\s+(?:\w+\s+){0,3}(?:write|save|create|append|replace|overwrite|rewrite|edit|modify|update)\s+(?:\w+\s+){0,3}(?:note|notes|notebook|page|journal|memo)\b/i.test(
      unquoted,
    )
  ) {
    return false;
  }
  const hasNotebookMention = NOTEBOOK_TARGET_RE.test(unquoted);
  for (const clause of splitRequestClauses(unquoted)) {
    if (isNegatedSaveClause(clause)) continue;
    const action = stripSavePrefix(clause);
    if (!action) continue;
    if (mode === 'replace') {
      if (NOTEBOOK_REPLACE_ACTION_RE.test(action) && (NOTEBOOK_TARGET_RE.test(action) || hasNotebookMention)) {
        return true;
      }
      continue;
    }
    if (NOTEBOOK_WRITE_ACTION_RE.test(action) && (NOTEBOOK_TARGET_RE.test(action) || hasNotebookMention)) {
      return true;
    }
  }
  return false;
}

/**
 * Decides whether a resumed Pass-2 `app_build` call is a reworded duplicate of an already-queued
 * Pass-1 build intent, rather than a genuinely distinct app over the same collections (e.g. a
 * calendar queued before approval vs a separate map, or a work calendar vs a family calendar).
 */
export function matchesPriorQueuedBuildIntent(
  prior: { appId?: string; request?: string; explicitModules?: string[]; resolvedModules?: string[] },
  candidate: { appId?: string; request?: string; explicitModules?: string[] },
  userText?: string,
): boolean {
  if (prior.appId !== candidate.appId) return false;
  if (candidate.explicitModules?.length) {
    const resolved = prior.resolvedModules ?? prior.explicitModules ?? [];
    if (
      resolved.length !== candidate.explicitModules.length ||
      !candidate.explicitModules.every(m => resolved.includes(m))
    ) {
      return false;
    }
  }
  const priorReq = prior.request?.trim() ?? '';
  const candReq = candidate.request?.trim() ?? '';
  if (!priorReq || !candReq) return true;

  const priorKinds = extractAppArchetypes(priorReq);
  const candKinds = extractAppArchetypes(candReq);
  if (priorKinds.size > 0 && candKinds.size > 0 && ![...candKinds].some(k => priorKinds.has(k))) {
    return false;
  }

  // Compare meaningful subject terms BEFORE generic archetype overlap so distinct apps of the
  // same type ("Work calendar" vs "Family calendar") never collapse on the shared word "calendar".
  const priorSubject = [...extractIntentTokens(priorReq)].filter(t => !APP_ARCHETYPE_WORDS.has(t));
  const candSubject = [...extractIntentTokens(candReq)].filter(t => !APP_ARCHETYPE_WORDS.has(t));
  if (priorSubject.length === 0 && candSubject.length === 0) return true;
  if (priorSubject.length === 0 || candSubject.length === 0) {
    // When the user explicitly asked for separate apps and Pass 2 introduces a specific subject
    // not present in a generic Pass 1 request, treat it as a distinct app.
    if (priorSubject.length === 0 && candSubject.length > 0 && userText && MULTIPLE_APPS_REQUEST_RE.test(userText)) {
      return false;
    }
    return true;
  }

  const priorSet = new Set(priorSubject);
  const candSet = new Set(candSubject);
  let shared = 0;
  for (const token of candSet) if (priorSet.has(token)) shared++;
  if (shared === 0) return false;
  // One subject set refining the other with zero conflicting subject terms is a rewording.
  if (shared === priorSet.size || shared === candSet.size) return true;
  const union = priorSet.size + candSet.size - shared;
  return shared / union >= 0.6;
}

/** Exhaustive status phrasing for resumed turn settlement summaries. */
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
