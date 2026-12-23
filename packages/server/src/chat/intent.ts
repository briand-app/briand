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

export function requestedAppChange(text: string, revising: boolean, hasAppContext: boolean): boolean {
  const request = text.trim().replace(/^(?:yes|sure|okay|ok)[,!.]?\s+/i, '');
  if (/\b(?:do not|don['’]t|never|without|avoid)\s+(?:\w+\s+){0,3}(?:build\w*|creat\w*|mak\w*)\b/i.test(request))
    return false;
  const command =
    /(?:^|[.!?;]\s*|\b(?:and|then)\s+)(?:please\s+)?(?:(?:could|can|will|would)\s+(?:you|we)(?:\s+please)?\s+|I\s+(?:want|need|would\s+like)\s+(?:you\s+)?to\s+|(?:let['’]s|we\s+should)\s+)?(?:make|build|create|generate|design|turn|convert|craft|spin\s+up|put\s+together|give me|show me|I(?:['’]d like| want| need| would like))\b/i.exec(
      request,
    );
  if (command) {
    const target = request.slice(command.index + command[0].length);
    const isDisplayOnlyCommand = /\b(?:give|show)\s+me\b/i.test(command[0]);
    if (
      /\b(?:app|apps|dapp|dapps|micro-dapp|micro-dapps|microapp|microapps|mini-app|mini\s+app|web\s+app|webapp|dashboard|tracker|viewer|website|application|tool|kanban|board|workspace|interface|portal|ui)\b/i.test(
        target,
      )
    )
      return true;
    if (
      !isDisplayOnlyCommand &&
      (/\b(?:interactive|live|personal|custom|standalone|web)\s+(?:[\w-]+\s+){0,2}(?:maps?|calendars?|agendas?|planners?|explorers?|visualizers?|managers?|gallery|galleries|organizers?|showcases?|schedules?|itinerary|itineraries)\b/i.test(
        target,
      ) ||
        /\b(?:explorers?|visualizers?|gallery|galleries|showcases?)\b/i.test(target))
    ) {
      return true;
    }
    if (
      hasAppContext &&
      !isDisplayOnlyCommand &&
      /^\s*(?:me\s+)?(?:one|it|that|this)(?:\s+(?:please|now|(?:for|from|with|using|out\s+of)\b[^.!?]*))?[.!]?$/i.test(
        target,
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

const ROUTINE_TARGET_NOUN_RE =
  /\b(?:routine|routines|briefing|briefings|brief|digest|digests|watch|watcher|watchers|monitor|monitors|alert|alerts|check-?in|check-?ins|recurring\s+reminders?|scheduled\s+(?:checks?|briefs?|briefings?|summar(?:y|ies)|reports?|updates?|tasks?|reminders?))\b/i;

const ROUTINE_SAVE_VERB_RE =
  /\b(?:create|set\s+up|setup|add|make|schedule|save|configure|enable|start|turn\s+on|activate|register|update|edit|change|modify|adjust|reschedule|move|rename|pause|resume|disable|turn\s+off|toggle|snooze|stop)\b/i;

const ROUTINE_CADENCE_RE =
  /\b(?:every|each)\s+(?:hour|morning|evening|night|day|weekday|weekdays|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d+\s*(?:hours?|days?|weeks?))\b/i;

const ROUTINE_CADENCE_ACTION_RE =
  /\b(?:brief|check|review|summarize|summary|digest|report|update|alert|notify|ping|tell|let\s+me\s+know|remind|watch|monitor|scan|look\s+for|track|send|give|post|run|recap)\b/i;

const ROUTINE_PROACTIVE_PHRASE_RE =
  /\b(?:brief\s+me|send\s+me\s+(?:a|an)?\s*(?:daily|weekly|hourly|weekday|morning|evening|nightly|proactive|scheduled|regular|recurring)?\s*(?:brief|briefing|digest|summary|update|report|alert|recap)|give\s+me\s+(?:a|an)\s+(?:daily|weekly|hourly|weekday|morning|evening|nightly|proactive|scheduled|regular|recurring)\s+(?:brief|briefing|digest|summary|update|report|recap)|(?:daily|weekly|hourly|weekdays?)\s+(?:at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?|brief|briefing|digest|summary|check|alert|watch|monitor|reminder|report|update))\b/i;

const ROUTINE_IMPERATIVE_WATCH_RE =
  /^(?:watch\b(?!\s+(?:this|that|the|a|an|my)?\s*(?:video|movie|film|show|episode|clip|stream|youtube|lecture|talk|recording)\b)|monitor\b|keep\s+an?\s+eye\s+on\b|alert\s+me\b|notify\s+me\b|ping\s+me\b|warn\s+me\b|(?:let\s+me\s+know|tell\s+me)\s+(?:when|if|whenever|every|daily|weekly|hourly)\b)/i;

const ROUTINE_DELETE_VERB_RE =
  /\b(?:delete|remove|cancel|clear|drop|erase|destroy|get\s+rid\s+of|trash|unsubscribe\s+from)\b/i;

/**
 * Returns true only when the user's own turn text explicitly asks to create, update,
 * schedule, pause/resume, or configure a proactive routine, briefing, or condition watch.
 * Prevents prompt-injected web/record results from silently persisting routines.
 */
export function requestedRoutineSave(text: string, updating: boolean): boolean {
  const unquoted = text.replace(/["“][^"”]*["”]|`[^`]*`/g, '').trim();
  if (!unquoted || isSelfAdviceQuestion(unquoted)) return false;
  if (
    /\b(?:don['’]t|do not|never|without|avoid|no need to)\s+(?:\w+\s+){0,3}(?:create|set\s+up|add|make|save|schedule|enable|start|update|change|modify|edit|run)\s+(?:\w+\s+){0,3}(?:routine|briefing|brief|digest|watch|alert|reminder)\b/i.test(
      unquoted,
    )
  ) {
    return false;
  }
  for (const clause of splitRequestClauses(unquoted)) {
    if (isNegatedSaveClause(clause)) continue;
    const action = stripSavePrefix(clause);
    if (!action) continue;
    if (ROUTINE_SAVE_VERB_RE.test(action) && ROUTINE_TARGET_NOUN_RE.test(action)) return true;
    if (
      updating &&
      ROUTINE_SAVE_VERB_RE.test(action) &&
      /\b(?:schedule|cadence|hourly|daily|weekly|weekdays?|morning|evening|reminder|brief(?:ing)?|watch|alert|routine)\b/i.test(
        action,
      )
    ) {
      return true;
    }
    if (ROUTINE_PROACTIVE_PHRASE_RE.test(action)) return true;
    if (ROUTINE_CADENCE_RE.test(action) && ROUTINE_CADENCE_ACTION_RE.test(unquoted)) return true;
    if (ROUTINE_IMPERATIVE_WATCH_RE.test(action)) return true;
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
  for (const clause of splitRequestClauses(unquoted)) {
    if (isNegatedSaveClause(clause)) continue;
    const action = stripSavePrefix(clause);
    if (!action) continue;
    if (ROUTINE_DELETE_VERB_RE.test(action) && ROUTINE_TARGET_NOUN_RE.test(action)) return true;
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
