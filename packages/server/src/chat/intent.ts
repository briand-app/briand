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
export const APP_UI_FEATURE_PAT =
  '(?:(?:pie|bar|line|area|donut|doughnut|scatter|sparkline)?\\s*charts?|graphs?|plots?|(?:search|filter|progress|nav|status|side)\\s+bars?|(?:calendar|data|card|photo)?\\s*grids?|(?:map|weekly|daily|monthly|agenda|timeline|kanban|board|grid|list|table|calendar|card|split|compact|detail)\\s+views?|views?|filters?|breakdowns?|summaries|summary|toggles?|columns?|rows?|tabs?|editors?|lists?|tables?|forms?|widgets?|cards?|(?:dark|light)\\s+mode|themes?|colors?|colours?|fonts?|layouts?|styles?|buttons?|(?:countdown\\s+)?timers?|counters?|headers?|footers?|sidebars?|drawers?|modals?|panels?|screens?|pages?|toolbars?|tooltips?|dropdowns?|sorting|sort|search|pagination|badges?|exports?|completed|darker|lighter)';
export const APP_UI_FEATURE_RE = new RegExp(`\\b(?:${APP_UI_FEATURE_PAT}|maps?)\\b`, 'i');
const NEGATED_APP_BUILD_RE = new RegExp(
  `\\b(?:do not|don['’]t|never|without|avoid)\\s+(?:\\w+\\s+){0,2}(?:build\\w*|creat\\w*|mak\\w*|generat\\w*|updat\\w*|revis\\w*|edit\\w*)\\s+(?:(?:me|us)\\s+)?(?:(?:a|an|the|any|another|new|my|our)\\s+)?(?:(?:[\\w-]+\\s+){0,2}${APP_TARGET_NOUN_PAT}|${APP_INTERACTIVE_TARGET_PAT}|(?:one|anything)(?=\\s*(?:$|[.!?,;]|for\\b|yet\\b|now\\b|please\\b))|it(?=\\s*(?:$|[.!?,;]|yet\\b|now\\b|please\\b)))\\b`,
  'i',
);
const APP_COMMAND_RE =
  /(?:^|[.!?;,]\s*|\b(?:and|then)\s+)(?:please\s+)?(?:(?:could|can|will|would)\s+(?:you|we)(?:\s+please)?\s+|I\s+(?:want|need|would\s+like)\s+(?:you\s+)?to\s+|(?:let['’]s|we\s+should)\s+)?(?:make|build|create|generate|design|turn|convert|craft|spin\s+up|put\s+together|give me|show me|I(?:['’]d like| want| need| would like))\b/gi;
const APP_REVISION_RE =
  /(?:^|[.!?;,]\s*|\b(?:and|then)\s+)(?:(?:please|also|now)\s+)*(?:(?:can|could|would|will)\s+(?:you|we)(?:\s+please)?\s+|i(?:['’]d|\s+would)?\s+(?:like|want|need)(?:\s+(?:for\s+)?you)?\s+to\s+|(?:let['’]s|we\s+should)\s+)?(?:revise|update|edit|redesign|improve|add|remove|change|fix|switch|tweak|polish|adjust|move|rename|show|hide|style|make|enable|disable)\b/gi;
const EXPLICIT_DELETE_CLAUSE_RE =
  /(?:^|[.!?;,]\s*|\b(?:and|then)\s+)(?:(?:please|also|now)\s+)*(?:(?:i(?:['’]d|\s+would)?\s+(?:like|love|want|need)(?:\s+(?:for\s+)?you)?\s+to|(?:can|could|would|will)\s+(?:you|we)(?:\s+please)?|let['’]s|we\s+should)\s+)?(?:delete|remove|erase|drop|clear|unbookmark|unfollow|cancel)\b(?!\s+(?:the\s+|an?\s+|this\s+|that\s+|my\s+|our\s+)?(?:[\w-]+\s+){0,2}(?:app|apps|dapp|dapps|micro-?apps?|micro-?dapps?|dashboard|tracker|website|interface|ui|preview)\b)/i;

/** True when any non-negated clause explicitly asks to delete or remove existing records. */
export function isExplicitDeleteRequest(text: string): boolean {
  if (
    /^\s*(?:(?:how|why|what|when|where|which|who)\s+(?:should|can|could|would|do|did|will)\s+i\b|(?:should|do|would|can|could)\s+i\b|what\s+happens\s+if\b|is\s+it\s+possible\s+to\b|explain\b)/i.test(
      text,
    )
  ) {
    return false;
  }
  return EXPLICIT_DELETE_CLAUSE_RE.test(text);
}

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
  const revMatches = [...request.matchAll(APP_REVISION_RE)];
  for (let i = 0; i < revMatches.length; i++) {
    const match = revMatches[i]!;
    const start = (match.index ?? 0) + match[0].length;
    const nextStart = revMatches[i + 1]?.index ?? request.length;
    const rawTail = request.slice(start, nextStart);
    const sentenceEnd = rawTail.search(/[.!?;\n]/);
    const target = sentenceEnd >= 0 ? rawTail.slice(0, sentenceEnd + 1) : rawTail;
    if (APP_TARGET_NOUN_RE.test(target)) return true;
    if (revising && (APP_UI_FEATURE_RE.test(target) || /\b(?:to|on|in|for)\s+(?:it|that|this)\b/i.test(target)))
      return true;
  }
  return false;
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
