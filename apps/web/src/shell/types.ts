import type { PersonalApp } from '@briand/shared/personal-apps';
import type { PurgePreviewPlan } from '@briand/shared/purge-plan';
import type { FeedbackFailureContext, FeedbackRating } from '@briand/shared/traces';
import type { Conversation, Memory, Message } from '../api';
import type { InviteCheckResponse } from '../mint';
import type { FeedbackScope } from '../trace-bundle';

/** Canonical top-level workspace destinations. */
export type WorkspaceView = 'chat' | 'activity' | 'memory' | 'data' | 'apps' | 'connections' | 'search' | 'settings';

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
  { mode: 'starter'; inviteCode?: string | null; invitePreview?: InviteCheckResponse | null } | { mode: 'signin' };

/** Live micro-app currently shown in the chat split pane (`ResponseDetails`). */
export interface ActiveAppPane {
  appId: string;
  versionId: string;
  name: string;
  buildJobId?: string;
  editableApp?: PersonalApp;
  openedAt?: string;
}

/** App opened in `AppCreator` from the live split pane. */
export interface EditingAppPane {
  app: PersonalApp;
  buildJobId?: string;
}

/** Cascading forget preview displayed before permanently removing a memory. */
export interface PurgePreviewState {
  ownerDid?: string;
  memory?: Memory;
  plan: PurgePreviewPlan;
}

/** Context passed into `FeedbackDialog` for ratings, chat failures, or job failures. */
export interface FeedbackModalState {
  scope: FeedbackScope;
  rating: FeedbackRating;
  source?: string;
  targetMessageId?: string;
  targetTraceId?: string;
  failure?: FeedbackFailureContext;
  conversation?: Conversation;
  messages?: Message[];
}

/** Profile setup modal mode. */
export type ProfileWizardMode = 'onboarding' | 'edit' | null;
