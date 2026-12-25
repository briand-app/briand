import { LayoutGrid, ListChecks, TrendingUp, X } from 'lucide-react';
import { browserBackground } from '../background-client';
import { browserData } from '../enbox';
import { retrySignInNow } from '../inference-auth';
import { WelcomeIllustration } from './WelcomeIllustration';
import { OnboardingFlow } from '../shell/OnboardingFlow';
import type { WorkspaceAppState } from '../shell/useWorkspaceApp';

const prompts = [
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
];

export function ChatWelcome({ app }: { app: WorkspaceAppState }) {
  const { invite, data, nav, session, chat } = app;
  const connected = !!session.status?.connected;
  const workspacePhase = session.backgroundConnection.phase;

  return (
    <section className="chat-welcome">
      <div className="welcome-intro">
        <WelcomeIllustration happy={session.justConnected} />
        <h1>
          Hi, I’m <em>Briand</em>.
        </h1>
        <p>
          {connected
            ? 'What can I help you with today?'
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
          onRetryWorkspace={() => {
            session.clearAppError();
            retrySignInNow();
            const owner = browserData.getSnapshot().did;
            void (owner ? invite.applyOnboardingInvite(owner) : Promise.resolve(true))
              .then(ok => {
                if (ok) {
                  retrySignInNow();
                  return browserBackground.ensureReady();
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
        {connected &&
          !invite.applyingInvite &&
          !invite.inviteApplyError &&
          workspacePhase !== 'connecting' &&
          workspacePhase !== 'error' && (
            <div className="chat-starters">
              {prompts.map(({ icon: Icon, title, hint, text }) => (
                <button
                  key={title}
                  type="button"
                  onClick={() => {
                    chat.setDraft(text);
                    chat.composerRef.current?.focus();
                  }}
                >
                  <Icon size={18} />
                  <span>
                    {title}
                    <small>{hint}</small>
                  </span>
                </button>
              ))}
            </div>
          )}
      </div>
    </section>
  );
}
