import type { TurnPlanPreview, TurnPlanStep } from '@briand/shared/background-jobs';
import { isRecord } from '@briand/shared/record-schema';
import type { InferenceProvider } from './inference.js';
import { parseGeneratedJson } from './capture/index.js';

export const TURN_PLAN_WAIT_CODE = 'TURN_PLAN_PREVIEW';

const EXPLICIT_PLAN_RE =
  /\b(?:make|draft|show|create|outline)\s+(?:me\s+)?a\s+plan\b|\bplan\s+out\s+and\b|\bstep[- ]by[- ]step\s+plan\b/i;
const APP_BUILD_RE =
  /\b(?:build|create|make|generate|update|revise)\b[^.!?\n]{0,80}\b(?:app|dashboard|planner|tracker|calendar\s+app|interactive\s+\w+|tool|widget)\b/i;
const LOOKUP_OR_SAVE_RE = /\b(?:find|search|look\s+up|research|gather|collect|save|add|import|extract|track|record)\b/i;
const RESEARCH_RE = /\b(?:find|search|look\s+up|research|gather|collect|scrape|compare)\b/i;
const SAVE_VERB_RE = /\b(?:save|add|track|record|organize|store|put|import|capture|log)\b/i;

const DATA_CATEGORY_PATTERNS: readonly RegExp[] = [
  /\b(?:events?|calendar|conference|meetup|agenda|schedule)\b/i,
  /\b(?:places?|venues?|restaurants?|hotels?|map|locations?)\b/i,
  /\b(?:tasks?|todos?|to-dos?|checklist|action\s+items?)\b/i,
  /\b(?:expenses?|receipts?|bills?|invoices?|transactions?|budget)\b/i,
  /\b(?:trips?|flights?|itinerar(?:y|ies)|bookings?|reservations?)\b/i,
  /\b(?:bookmarks?|links?|reading\s+list|articles?)\b/i,
  /\b(?:notes?|notebook|pages?|journal)\b/i,
  /\b(?:contacts?|people|emails?)\b/i,
  /\b(?:watchlist|stocks?|tickers?|portfolio)\b/i,
  /\b(?:reminders?)\b/i,
  /\b(?:goals?|habits?)\b/i,
];

/**
 * Identifies compound multi-step requests that benefit from a compact editable
 * plan preview before Briand runs research, saves, or app builds.
 * Simple questions, single lookups, single saves, voiceMode, voiceDump, and
 * quickCapture always stay instant with zero pause.
 */
export function isCompoundMultiStepRequest(
  text: string,
  options: { hasAttachments?: boolean; quickCapture?: boolean; voiceMode?: boolean; voiceDump?: boolean } = {},
): boolean {
  if (options.quickCapture || options.voiceMode || options.voiceDump) return false;
  const trimmed = text.trim();
  if (trimmed.length < 24) return false;
  if (EXPLICIT_PLAN_RE.test(trimmed)) return true;
  if (APP_BUILD_RE.test(trimmed) && LOOKUP_OR_SAVE_RE.test(trimmed)) return true;
  if (RESEARCH_RE.test(trimmed) && SAVE_VERB_RE.test(trimmed)) {
    const matchedCategories = DATA_CATEGORY_PATTERNS.reduce((count, re) => count + (re.test(trimmed) ? 1 : 0), 0);
    if (matchedCategories >= 2) return true;
  }
  return false;
}

function heuristicPlan(text: string, hasAttachments?: boolean): TurnPlanPreview {
  const steps: TurnPlanStep[] = [];
  if (hasAttachments) {
    steps.push({ id: 'step-attachments', title: 'Review attached files and extract key details', enabled: true });
  }
  if (RESEARCH_RE.test(text)) {
    steps.push({ id: 'step-research', title: 'Look up current details and verify sources', enabled: true });
  }
  if (SAVE_VERB_RE.test(text) || hasAttachments) {
    steps.push({
      id: 'step-save',
      title: 'Prepare structured records for your review',
      detail: 'Nothing is saved until you approve the card.',
      enabled: true,
    });
  }
  if (APP_BUILD_RE.test(text)) {
    steps.push({
      id: 'step-app',
      title: 'Build or update your personal app',
      detail: 'Starts after any requested records are confirmed.',
      enabled: true,
    });
  }
  if (steps.length < 2) {
    steps.push({ id: 'step-gather', title: 'Gather relevant context and check your collections', enabled: true });
    steps.push({ id: 'step-respond', title: 'Complete the requested steps and summarize results', enabled: true });
  }
  return {
    summary: 'Here is how Briand plans to handle this request.',
    steps: steps.slice(0, 5),
    status: 'pending',
  };
}

/**
 * Drafts a compact 2–5 step plain-English plan preview for a compound request.
 * Never throws on model errors or invalid JSON; falls back cleanly to a heuristic plan.
 */
export async function draftTurnPlan(
  inference: InferenceProvider,
  text: string,
  options: { signal?: AbortSignal; timeZone?: string; hasAttachments?: boolean } = {},
): Promise<TurnPlanPreview> {
  const fallback = heuristicPlan(text, options.hasAttachments);
  try {
    const response = await inference.generate({
      purpose: 'capture',
      maxTokens: 600,
      timeoutMs: 12_000,
      signal: options.signal,
      system:
        'Break the user request into 2 to 5 concise, plain-English action steps before work begins. ' +
        'Return ONLY JSON {"summary":"one short sentence","steps":[{"id":"step-1","title":"short action title","detail":"optional brief note"}]}. ' +
        'Never include protocol URIs, schema paths, internal tool names, or secrets. Mention that saving records waits for user confirmation when relevant.',
      prompt: JSON.stringify({
        request: text.slice(0, 4000),
        hasAttachments: Boolean(options.hasAttachments),
        ...(options.timeZone ? { timeZone: options.timeZone } : {}),
      }),
    });
    const parsed = parseGeneratedJson(response.content);
    if (!isRecord(parsed) || !Array.isArray(parsed.steps)) return fallback;
    const summary =
      typeof parsed.summary === 'string' && parsed.summary.trim()
        ? parsed.summary.trim().slice(0, 200)
        : fallback.summary;
    const seen = new Set<string>();
    const steps: TurnPlanStep[] = [];
    for (let idx = 0; idx < parsed.steps.length && steps.length < 5; idx++) {
      const raw = parsed.steps[idx];
      if (!isRecord(raw) || typeof raw.title !== 'string') continue;
      const title = raw.title.trim().slice(0, 160);
      if (!title) continue;
      const rawId =
        typeof raw.id === 'string' && /^[a-z0-9][a-z0-9_-]{0,40}$/i.test(raw.id.trim())
          ? raw.id.trim()
          : `step-${idx + 1}`;
      let id = rawId;
      if (seen.has(id)) {
        let suffix = idx + 1;
        while (seen.has(`step-${suffix}`)) suffix++;
        id = `step-${suffix}`;
      }
      seen.add(id);
      const detail = typeof raw.detail === 'string' && raw.detail.trim() ? raw.detail.trim().slice(0, 240) : undefined;
      steps.push({ id, title, ...(detail ? { detail } : {}), enabled: true });
    }
    if (steps.length < 2) return fallback;
    return { summary, steps, status: 'pending' };
  } catch {
    return fallback;
  }
}
