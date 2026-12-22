import type { PersonalApp } from '@briand/shared/personal-apps';
import type { PurgePreviewPlan } from '@briand/shared/purge-plan';
import type { FeedbackFailureContext, FeedbackRating } from '@briand/shared/traces';
import type { Conversation, Memory, Message } from '../api';
import type { InvitePreview } from '../mint-client';

/** Every view the workspace can show. `inbox` and `workers` are legacy URL aliases. */
export type WorkspaceView =
  'chat' | 'activity' | 'memory' | 'data' | 'apps' | 'connections' | 'search' | 'settings' | 'workers' | 'inbox';

/** A primary navigation destination with legacy URL aliases resolved. */
export type PrimaryView = 'chat' | 'activity' | 'memory' | 'data' | 'apps' | 'connections' | 'search' | 'settings';

/** Deep-link URL query locators parsed from `window.location.search`. */
export interface UrlLocators {
  view: WorkspaceView;
  jobId?: string;
  receiptId?: string;
  memoryId?: string;
  reviewId?: string;
  moduleUri?: string;
  recordId?: string;
  recordPath?: string;
  recordParent?: string;
  conversationId?: string;
  messageId?: string;
}

/** Explicit wallet connection intent selected in the onboarding flow. */
export type OnboardingConnectIntent =
  { mode: 'starter'; inviteCode?: string | null; invitePreview?: InvitePreview | null } | { mode: 'signin' };

/** Live micro-app currently shown in the chat split pane (`ResponseDetails`). */
export interface ActiveAppPane {
  appId: string;
  versionId: string;
  name: string;
  publishedUrl?: string;
  publishedVersion?: string;
  buildJobId?: string;
  editableApp?: PersonalApp;
  openedAt?: string;
}

/** App opened in `AppCreator` from the live split pane. */
export interface EditingAppPane {
  app: PersonalApp;
  buildJobId?: string;
}

/** Server-staged inbox items counted separately from local unreviewed memories. */
export interface RemoteInboxCounts {
  remoteTotal: number;
  connectorMemoryIds: string[];
}

/** Cascading forget preview displayed before permanently removing a memory. */
export interface PurgePreviewState {
  memory?: Memory;
  plan: PurgePreviewPlan;
}

/** Context passed into `FeedbackDialog` for ratings, chat failures, or job failures. */
export interface FeedbackModalState {
  rating: FeedbackRating;
  targetMessageId?: string;
  targetTraceId?: string;
  failure?: FeedbackFailureContext;
  conversation?: Conversation;
  messages?: Message[];
}

/** Profile setup modal mode. */
export type ProfileWizardMode = 'onboarding' | 'edit' | null;
