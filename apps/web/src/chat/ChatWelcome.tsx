import { useState } from 'react';
import {
  ArrowUpRight,
  BookOpen,
  CalendarDays,
  LayoutGrid,
  ListChecks,
  Map,
  RefreshCw,
  ShoppingBasket,
  Sun,
  TrendingUp,
  Utensils,
  X,
} from 'lucide-react';
import { browserBackground } from '../background-client';
import { browserData } from '../enbox';
import { retrySignInNow } from '../inference-auth';
import { WelcomeIllustration } from './WelcomeIllustration';
import type { HomeState } from './useHome';
import { OnboardingFlow } from '../shell/OnboardingFlow';
import type { WorkspaceAppState } from '../shell/useWorkspaceApp';

const suggestions = [
  [
    {
      icon: TrendingUp,
      title: 'Save a watchlist',
      hint: 'Keep an eye on your stocks',
      text: 'Keep track of these stocks for me: ',
    },
    {
      icon: ListChecks,
      title: 'Find a saved task',
      hint: 'See what’s still on your list',
      text: 'Which tasks have I saved that still need my attention?',
    },
    {
      icon: LayoutGrid,
      title: 'Build a personal app',
      hint: 'Make a daily task planner',
      text: 'Build me an app that uses my saved tasks to help me decide what to work on today.',
    },
  ],
  [
    {
      icon: Sun,
      title: 'Plan my day',
      hint: 'Make room for what matters',
      text: 'Help me plan my day around my priorities. Ask me what I need to get done first.',
    },
    {
      icon: Utensils,
      title: 'Find dinner ideas',
      hint: 'Use what’s already at home',
      text: 'Suggest three simple dinners with ingredients I already have. Ask me what’s in my kitchen.',
    },
    {
      icon: Map,
      title: 'Plan a getaway',
      hint: 'Build a weekend itinerary',
      text: 'Help me plan a weekend getaway. Ask where I’m starting from and what I enjoy.',
    },
  ],
  [
    {
      icon: BookOpen,
      title: 'Start a reading list',
      hint: 'Keep books for later',
      text: 'Help me start a reading list. Ask which books I want to add first.',
    },
    {
      icon: ShoppingBasket,
      title: 'Make a shopping list',
      hint: 'Organize items by aisle',
      text: 'Help me turn my meal ideas into a shopping list, grouped by supermarket aisle.',
    },
    {
      icon: CalendarDays,
      title: 'Review my week',
      hint: 'Look ahead to upcoming plans',
      text: 'What’s on my calendar this week, and what should I prepare ahead of time?',
    },
  ],
];

export function ChatStarters({ app }: { app: WorkspaceAppState }) {
  const { chat, session, invite } = app;
  const [group, setGroup] = useState(0);
  const phase = session.backgroundConnection.phase;
  if (
    chat.draft.trim() ||
    app.attachments.draftAttachments.length ||
    app.voice.voice.phase !== 'idle' ||
    chat.busy ||
    invite.applyingInvite ||
    invite.inviteApplyError ||
    phase === 'connecting' ||
    phase === 'error'
  )
    return null;
  return (
    <section className="chat-starters" aria-label="Chat suggestions">
      <div className="starter-heading">
        <span>Try asking</span>
        <button type="button" className="text-button" onClick={() => setGroup(i => (i + 1) % suggestions.length)}>
          <RefreshCw size={14} /> More ideas
        </button>
      </div>
      <div className="starter-list" aria-live="polite">
        {suggestions[group].map(({ icon: Icon, title, hint, text }) => (
          <button
            key={title}
            type="button"
            onClick={() => {
              chat.setDraft(text);
              chat.composerRef.current?.focus();
            }}
          >
            <Icon size={19} className="starter-icon" />
            <span>
              {title}
              <small>{hint}</small>
            </span>
            <ArrowUpRight className="starter-arrow" size={16} />
          </button>
        ))}
      </div>
    </section>
  );
}

export function ChatWelcome({ app, home }: { app: WorkspaceAppState; home: HomeState }) {
  const { invite, data, nav, session, chat } = app;
  const connected = !!session.status?.connected;
  const workspacePhase = session.backgroundConnection.phase;

  return (
    <section className="chat-welcome">
      <div className="welcome-intro">
        <WelcomeIllustration happy={session.justConnected} />
        <h1>
          {home.name ? (
            <>
              {home.greeting}, <em>{home.name}</em>.
            </>
          ) : (
            <>
              Hi, I’m <em>Briand</em>.
            </>
          )}
        </h1>
        <p>
          {connected
            ? home.greeting && !home.name
              ? `${home.greeting}. What’s on your mind?`
              : 'What can I help you with today?'
            : 'Your personal AI sidekick. I can remember the little things, organize your day, and build tools just for you.'}
        </p>
      </div>
      <div className="welcome-actions">
        {!connected && session.error && (
          <div className="error-banner" role="alert">
            <span>{session.error}</span>
            <div>
              {session.browser.phase === 'error' && (
                <button onClick={() => void session.startConnection()}>Connect</button>
              )}
              <button aria-label="Dismiss error" onClick={session.clearAppError}>
                <X size={15} />
              </button>
            </div>
          </div>
        )}
        <OnboardingFlow
          initializing={session.browser.phase === 'initializing'}
          connected={connected}
          ownerDid={session.browser.did}
          preparingStorage={!connected && invite.preparingStorage}
          walletConnecting={!connected && session.browser.phase === 'connecting'}
          workspacePhase={workspacePhase}
          workspaceStage={session.backgroundConnection.stage}
          workspaceError={session.backgroundConnection.error}
          workspaceErrorCode={session.backgroundConnection.errorCode}
          loadingData={data.loadingData}
          keyLockerReady={session.status?.keyLockerReady}
          cancelledNote={session.connectNote}
          justConnected={session.justConnected}
          pendingInviteCode={invite.pendingInviteCode}
          pendingInvitePreview={invite.pendingInvitePreview}
          onboardingCreditsReady={invite.onboardingCreditsReady}
          storageAlreadySplit={invite.storageAlreadySplit}
          applyingInvite={invite.applyingInvite}
          inviteAppliedNote={invite.inviteAppliedNote}
          inviteApplyError={invite.inviteApplyError}
          onPendingInviteChange={invite.setPendingInvite}
          onPendingInvitePreviewChange={invite.setPendingInvitePreview}
          onConnect={intent => void session.startConnection(intent)}
          onConnectWithoutInvite={session.connectWithoutInvite}
          onRetryInvite={() => {
            if (!session.browser.did) return;
            session.clearAppError();
            retrySignInNow();
            void invite.applyOnboardingInvite(session.browser.did).then(ok => {
              if (ok) {
                retrySignInNow();
                void browserBackground.ensureReady().catch(err => session.setAppError(err));
              }
            });
          }}
          onDismissInviteError={() => {
            session.clearAppError();
            retrySignInNow();
            invite.dismissInviteError();
            void browserBackground.ensureReady().catch(err => session.setAppError(err));
          }}
          onRetryWorkspace={forceNew => {
            session.clearAppError();
            retrySignInNow();
            const owner = browserData.getSnapshot().did;
            void (owner ? invite.applyOnboardingInvite(owner) : Promise.resolve(true))
              .then(ok => {
                if (ok) {
                  retrySignInNow();
                  return forceNew ? browserBackground.retry(true) : browserBackground.ensureReady();
                }
              })
              .catch(err => session.setAppError(err));
          }}
          onRenewWallet={() => void session.renewBrowser()}
          onDisconnect={() => void session.disconnect()}
          onOpenSettings={() => nav.navigate('settings')}
          onDismissReady={() => {
            session.setJustConnected(false);
            invite.clearInviteAppliedNote();
          }}
        />
        {chat.citedConversationMissing && (
          <div className="inline-warning" role="status" data-testid="citation-unavailable">
            <strong>This cited conversation is no longer available.</strong>
            <p className="field-hint">It may have been deleted, forgotten, or belongs to a different wallet account.</p>
          </div>
        )}
      </div>
    </section>
  );
}
