import { LayoutGrid, ListChecks, TrendingUp, X } from 'lucide-react';
import type { BackgroundSetupStage } from '../background-client';
import { BriandMark } from '../shared/BriandMark';
import type { InvitePreview } from '../mint-client';
import { OnboardingFlow } from '../shell/OnboardingFlow';
import type { OnboardingConnectIntent } from '../shell/types';

const prompts = [
  {
    icon: TrendingUp,
    title: 'Save a watchlist',
    hint: 'Track stocks you care about',
    text: 'Keep track of these stocks for me: ',
  },
  {
    icon: ListChecks,
    title: 'Find a saved task',
    hint: 'Ask about anything you have saved',
    text: 'Which tasks have I saved that still need my attention?',
  },
  {
    icon: LayoutGrid,
    title: 'Build a personal app',
    hint: 'Turn your data into a tool',
    text: 'Build me an app that uses my saved tasks to help me decide what to work on today.',
  },
];

export interface ChatWelcomeProps {
  initializing: boolean;
  connected: boolean;
  ownerDid?: string;
  browserError: boolean;
  error: string;
  preparingStorage: boolean;
  walletConnecting: boolean;
  workspacePhase: 'idle' | 'connecting' | 'ready' | 'error';
  workspaceStage?: BackgroundSetupStage;
  workspaceError?: string;
  workspaceErrorCode?: string;
  loadingData: boolean;
  cancelledNote: string;
  justConnected: boolean;
  pendingInviteCode: string | null;
  pendingInvitePreview: InvitePreview | null;
  onboardingCreditsReady: number;
  storageAlreadySplit: boolean;
  applyingInvite: boolean;
  inviteAppliedNote: string;
  inviteApplyError: string;
  citedConversationMissing: boolean;
  onDismissError: () => void;
  onPendingInviteChange: (code: string | null) => void;
  onPendingInvitePreviewChange: (preview: InvitePreview | null) => void;
  onConnect: (intent?: OnboardingConnectIntent) => void;
  onConnectWithoutInvite: () => void;
  onRetryInvite: () => void;
  onDismissInviteError: () => void;
  onRetryWorkspace: () => void;
  onRenewWallet: () => void;
  onDisconnect: () => void;
  onOpenSettings: () => void;
  onDismissReady: () => void;
  onSelectPrompt: (text: string) => void;
}

export function ChatWelcome({
  initializing,
  connected,
  ownerDid,
  browserError,
  error,
  preparingStorage,
  walletConnecting,
  workspacePhase,
  workspaceStage,
  workspaceError,
  workspaceErrorCode,
  loadingData,
  cancelledNote,
  justConnected,
  pendingInviteCode,
  pendingInvitePreview,
  onboardingCreditsReady,
  storageAlreadySplit,
  applyingInvite,
  inviteAppliedNote,
  inviteApplyError,
  citedConversationMissing,
  onDismissError,
  onPendingInviteChange,
  onPendingInvitePreviewChange,
  onConnect,
  onConnectWithoutInvite,
  onRetryInvite,
  onDismissInviteError,
  onRetryWorkspace,
  onRenewWallet,
  onDisconnect,
  onOpenSettings,
  onDismissReady,
  onSelectPrompt,
}: ChatWelcomeProps) {
  return (
    <section className="chat-welcome">
      <span className="welcome-mark">
        <BriandMark className="lively" title="Briand" mood={justConnected ? 'happy' : 'bright'} follow />
      </span>
      <h1>
        Hi, I’m <em>Briand</em>.
      </h1>
      <p>
        Your personal AI sidekick. Everything you save lives in your own Enbox Node — portable and under your control.
      </p>
      {!connected && error && (
        <div className="error-banner" role="alert">
          <span>{error}</span>
          <div>
            {browserError && <button onClick={() => onConnect()}>Connect</button>}
            <button aria-label="Dismiss error" onClick={onDismissError}>
              <X size={15} />
            </button>
          </div>
        </div>
      )}
      <OnboardingFlow
        initializing={initializing}
        connected={connected}
        ownerDid={ownerDid}
        preparingStorage={!connected && preparingStorage}
        walletConnecting={!connected && walletConnecting}
        workspacePhase={workspacePhase}
        workspaceStage={workspaceStage}
        workspaceError={workspaceError}
        workspaceErrorCode={workspaceErrorCode}
        loadingData={loadingData}
        cancelledNote={cancelledNote}
        justConnected={justConnected}
        pendingInviteCode={pendingInviteCode}
        pendingInvitePreview={pendingInvitePreview}
        onboardingCreditsReady={onboardingCreditsReady}
        storageAlreadySplit={storageAlreadySplit}
        applyingInvite={applyingInvite}
        inviteAppliedNote={inviteAppliedNote}
        inviteApplyError={inviteApplyError}
        onPendingInviteChange={onPendingInviteChange}
        onPendingInvitePreviewChange={onPendingInvitePreviewChange}
        onConnect={onConnect}
        onConnectWithoutInvite={onConnectWithoutInvite}
        onRetryInvite={onRetryInvite}
        onDismissInviteError={onDismissInviteError}
        onRetryWorkspace={onRetryWorkspace}
        onRenewWallet={onRenewWallet}
        onDisconnect={onDisconnect}
        onOpenSettings={onOpenSettings}
        onDismissReady={onDismissReady}
      />
      {citedConversationMissing && (
        <div className="inline-warning" role="status" data-testid="citation-unavailable">
          <strong>This cited conversation is no longer available.</strong>
          <p className="field-hint">It may have been deleted, forgotten, or belongs to a different wallet account.</p>
        </div>
      )}
      {connected &&
        !applyingInvite &&
        !inviteApplyError &&
        workspacePhase !== 'connecting' &&
        workspacePhase !== 'error' && (
          <div className="chat-starters">
            {prompts.map(({ icon: Icon, title, hint, text }) => (
              <button key={title} type="button" onClick={() => onSelectPrompt(text)}>
                <Icon size={18} />
                <span>
                  {title}
                  <small>{hint}</small>
                </span>
              </button>
            ))}
          </div>
        )}
    </section>
  );
}
