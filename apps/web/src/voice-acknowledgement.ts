/** Natural, non-robotic spoken acknowledgements & live progress cues for Voice Mode.
 *
 * Design principles:
 * - Fast replies (< ~0.9s) stay silent — zero unnecessary filler.
 * - Medium/slower turns get ONE warm, context-matched verbal nod (3–7 words) aligned
 *   with either what the user asked or what Briand's live tools are actually doing.
 * - Long multi-step turns (> 5s after cue #1) may get at most ONE calm follow-up cue
 *   (hard cap: 2 spoken cues max per turn).
 * - Internal plumbing ("Preparing request", "Running safety checks", etc.) is never spoken.
 * - Phrases rotate across turns so Briand never sounds repetitive or IVR-like.
 * - Spoken cues are strictly ephemeral audio/UI state — never persisted in chat history.
 */

export type AckCategory =
  | 'web'
  | 'reading_page'
  | 'records'
  | 'saving'
  | 'calculating'
  | 'image'
  | 'app'
  | 'thinking'
  | 'wrapping_up'
  | 'wait';

const POOLS: Record<AckCategory, readonly string[]> = {
  web: [
    'Let me look that up real quick.',
    'Checking the latest on that.',
    'One sec, pulling that up.',
    'Let me check on that for you.',
  ],
  reading_page: [
    'Taking a quick look at what I found.',
    'Reading through the details now.',
  ],
  records: [
    'Let me check what I have on that.',
    'Checking your notes and records.',
    'One sec, pulling that up for you.',
    'Let me look through your records.',
  ],
  saving: [
    'Got it, saving that now.',
    'On it — updating that for you.',
    'Sure thing, putting that in now.',
  ],
  calculating: [
    'Crunching the numbers on that.',
    'Working through the details now.',
    'Running the numbers real quick.',
  ],
  image: [
    'Sketching that up for you.',
    'Putting that image together now.',
  ],
  app: [
    'Starting on that app for you.',
    'Putting that app together now.',
  ],
  thinking: [
    'Good question — give me a second.',
    'Let me think through a few angles.',
    'Hmm, let me mull that over.',
    'Ooh, good one — let me think.',
  ],
  wrapping_up: [
    'Found a few good details — pulling them together.',
    'Got what I need, putting it together now.',
    'Almost there — wrapping this up.',
  ],
  wait: [
    'One sec, thinking on that.',
    'Give me just a moment.',
    'Hang on, almost got it.',
  ],
};

const LIVE_WEB_CUE =
  /\b(weather|forecast|temperature|rain|news|headlines?|score|scores|price|prices|quote|market|crypto|latest|current|currently|live|right now|who won|what happened|search|look up|lookup|hours|open now|traffic|flight|flights)\b|https?:\/\//i;

const PERSONAL_RECORDS_CUE =
  /\b(my|mine|remember|recall|saved|notes?|schedule|calendar|events?|meetings?|appointments?|watchlist|stocks?|portfolio|holdings?|budget|expenses?|bills?|tasks?|todos?|goals?|habits?|profile|what did i|what did we)\b/i;

const SAVE_ACTION_CUE =
  /\b(save|add|track|log|remind|update|edit|change|delete|remove|forget|keep track)\b/i;

const BRAINSTORM_OR_COMPLEX_CUE =
  /\b(topics?|ideas?|brainstorm|suggest|recommend|plan|compare|contrast|explain|help me|think about|should i|advice|strategy|tradeoffs?|pros and cons|outline|draft|write|summarize|analyze|analyse)\b/i;

const IGNORED_STATUS_LABELS = new Set([
  '',
  'queued',
  'sending to briand…',
  'sending to briand',
  'preparing request',
  'loading conversation',
  'context ready',
  'running safety checks',
  'thinking',
  'thinking…',
  'reasoning',
  'generating response',
  'response ready',
  'preparing voice…',
]);

export interface ParsedStatusCue {
  category: AckCategory;
  /** Optional safe collection label from the trusted Briand directory, e.g. "Calendar". */
  collection?: string;
}

/** Map a server progress status label into a natural spoken category (or null for internal plumbing). */
export function classifyStatusLabel(rawLabel: string): ParsedStatusCue | null {
  const label = rawLabel.trim();
  const lower = label.toLowerCase();
  if (IGNORED_STATUS_LABELS.has(lower)) return null;

  if (lower.includes('searching the web')) return { category: 'web' };
  if (lower.includes('reading web page')) return { category: 'reading_page' };
  if (lower.includes('gathering context') || lower.includes('reading your records') || lower.includes('checking your collections')) {
    return { category: 'records' };
  }
  const checkingMatch = /^Checking\s+([A-Za-z0-9 &'-]{2,28})$/.exec(label);
  if (checkingMatch) {
    return { category: 'records', collection: checkingMatch[1].trim() };
  }
  if (lower.startsWith('saving') || lower.startsWith('updating') || lower.startsWith('removing')) {
    const saveMatch = /^(?:Saving to|Updating|Removing from)\s+([A-Za-z0-9 &'-]{2,28})$/.exec(label);
    return { category: 'saving', ...(saveMatch ? { collection: saveMatch[1].trim() } : {}) };
  }
  if (lower.includes('calculation') || lower.includes('analysis') || lower.includes('inspecting attached')) {
    return { category: 'calculating' };
  }
  if (lower.includes('generating image')) return { category: 'image' };
  if (lower.includes('building app') || lower.includes('publishing app')) return { category: 'app' };
  if (lower.includes('analyzing results')) return { category: 'wrapping_up' };
  return null;
}

/** Predict the natural initial acknowledgement category and onset delay directly from what the user asked. */
export function classifyTranscriptIntent(transcript: string): {
  category: AckCategory;
  delayMs: number;
} {
  const trimmed = transcript.trim();
  if (LIVE_WEB_CUE.test(trimmed)) {
    return { category: 'web', delayMs: 750 };
  }
  if (SAVE_ACTION_CUE.test(trimmed) && PERSONAL_RECORDS_CUE.test(trimmed)) {
    return { category: 'saving', delayMs: 800 };
  }
  if (PERSONAL_RECORDS_CUE.test(trimmed)) {
    return { category: 'records', delayMs: 850 };
  }
  if (BRAINSTORM_OR_COMPLEX_CUE.test(trimmed) || trimmed.length >= 60) {
    return { category: 'thinking', delayMs: 950 };
  }
  // Short, simple factual / conversational turns stay silent unless unusually slow
  return { category: 'wait', delayMs: 2_200 };
}

/** Per-session phrase picker that never repeats the same phrase back-to-back. */
export class AckPhrasePicker {
  private readonly cursors = new Map<AckCategory, number>();
  private lastPhrase = '';

  constructor(private readonly seed = Math.floor(Math.random() * 1000)) {}

  pick(category: AckCategory, collection?: string): string {
    if (collection) {
      const clean = collection.replace(/\s+/g, ' ').trim();
      if (clean.length >= 2 && clean.length <= 28) {
        const templates =
          category === 'saving'
            ? [`On it — updating your ${clean}.`, `Got it, adding that to your ${clean}.`]
            : [`Let me check your ${clean}.`, `Pulling up your ${clean} now.`];
        const idx = ((this.cursors.get(category) ?? 0) + this.seed) % templates.length;
        this.cursors.set(category, (this.cursors.get(category) ?? 0) + 1);
        const chosen = templates[idx];
        this.lastPhrase = chosen;
        return chosen;
      }
    }

    const pool = POOLS[category];
    const startIdx = ((this.cursors.get(category) ?? 0) + this.seed) % pool.length;
    let chosen = pool[startIdx];
    if (chosen === this.lastPhrase && pool.length > 1) {
      chosen = pool[(startIdx + 1) % pool.length];
    }
    this.cursors.set(category, (this.cursors.get(category) ?? 0) + 1);
    this.lastPhrase = chosen;
    return chosen;
  }
}

export interface TurnAcknowledgementOptions {
  picker: AckPhrasePicker;
  onSpeak: (phrase: string) => void;
  /** Minimum wait before a live status step triggers a spoken cue (ms, default 260). */
  statusDebounceMs?: number;
  /** Minimum spacing between cue #1 and an optional cue #2 on long turns (ms, default 5000). */
  followUpSpacingMs?: number;
  /** Max spoken cues per turn (default 2). */
  maxCuesPerTurn?: number;
}

/** Coordinates natural spoken acknowledgements for a single Voice Mode turn.
 * Cancels cleanly the instant the real answer arrives, fails, or is interrupted. */
export class TurnAcknowledgementCoordinator {
  private readonly statusDebounceMs: number;
  private readonly followUpSpacingMs: number;
  private readonly maxCuesPerTurn: number;

  private active = false;
  private emittedCount = 0;
  private lastEmittedAt = 0;
  private lastCategory: AckCategory | null = null;
  private intentTimer?: ReturnType<typeof setTimeout>;
  private statusTimer?: ReturnType<typeof setTimeout>;
  private longWaitTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: TurnAcknowledgementOptions) {
    this.statusDebounceMs = options.statusDebounceMs ?? 260;
    this.followUpSpacingMs = options.followUpSpacingMs ?? 5_000;
    this.maxCuesPerTurn = options.maxCuesPerTurn ?? 2;
  }

  /** Begin pacing for a newly submitted spoken turn. */
  start(transcript: string): void {
    this.stop();
    this.active = true;
    this.emittedCount = 0;
    this.lastEmittedAt = 0;
    this.lastCategory = null;

    const intent = classifyTranscriptIntent(transcript);
    this.intentTimer = setTimeout(() => {
      this.intentTimer = undefined;
      if (!this.active || this.emittedCount > 0) return;
      this.emit(intent.category);
    }, intent.delayMs);
  }

  /** Inform the coordinator of a live server status label (e.g. "Searching the web"). */
  onStatus(label: string): void {
    if (!this.active || this.emittedCount >= this.maxCuesPerTurn) return;
    const parsed = classifyStatusLabel(label);
    if (!parsed) return;

    // Never repeat the same work category back-to-back in one turn
    if (this.lastCategory === parsed.category) return;

    // For cue #1, supersede the generic intent timer with the exact real action after a brief debounce
    if (this.emittedCount === 0) {
      if (this.intentTimer !== undefined) {
        clearTimeout(this.intentTimer);
        this.intentTimer = undefined;
      }
      if (this.statusTimer !== undefined) clearTimeout(this.statusTimer);
      this.statusTimer = setTimeout(() => {
        this.statusTimer = undefined;
        if (!this.active || this.emittedCount > 0) return;
        this.emit(parsed.category, parsed.collection);
      }, this.statusDebounceMs);
      return;
    }

    // For cue #2 (long multi-step turns only), enforce generous spacing so Briand never feels chatty
    const elapsed = Date.now() - this.lastEmittedAt;
    if (elapsed < this.followUpSpacingMs) return;
    if (this.statusTimer !== undefined) clearTimeout(this.statusTimer);
    this.statusTimer = setTimeout(() => {
      this.statusTimer = undefined;
      if (!this.active || this.emittedCount >= this.maxCuesPerTurn) return;
      if (Date.now() - this.lastEmittedAt < this.followUpSpacingMs) return;
      this.emit(parsed.category, parsed.collection);
    }, this.statusDebounceMs);
  }

  private emit(category: AckCategory, collection?: string): void {
    if (!this.active || this.emittedCount >= this.maxCuesPerTurn) return;
    const phrase = this.options.picker.pick(category, collection);
    this.emittedCount++;
    this.lastEmittedAt = Date.now();
    this.lastCategory = category;
    this.options.onSpeak(phrase);

    // Schedule at most one calm long-wait reassurance if the turn is still running 7s later
    if (this.emittedCount < this.maxCuesPerTurn && this.longWaitTimer === undefined) {
      this.longWaitTimer = setTimeout(() => {
        this.longWaitTimer = undefined;
        if (!this.active || this.emittedCount >= this.maxCuesPerTurn) return;
        this.emit('wrapping_up');
      }, 7_000);
    }
  }

  /** Stop all timers immediately (called on answer arrival, waiting card, error, interrupt, or close). */
  stop(): void {
    this.active = false;
    if (this.intentTimer !== undefined) {
      clearTimeout(this.intentTimer);
      this.intentTimer = undefined;
    }
    if (this.statusTimer !== undefined) {
      clearTimeout(this.statusTimer);
      this.statusTimer = undefined;
    }
    if (this.longWaitTimer !== undefined) {
      clearTimeout(this.longWaitTimer);
      this.longWaitTimer = undefined;
    }
  }
}
