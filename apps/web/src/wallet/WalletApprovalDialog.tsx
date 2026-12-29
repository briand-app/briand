import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowUpRight, Check, Laptop, LoaderCircle, Lock, MessageSquareQuote, Smartphone, X } from 'lucide-react';
import {
  ConnectClient,
  type ConnectClientMetadata,
  type ConnectPermissionRequest,
  type ConnectResult,
  type ConnectVerificationSymbol,
  type WalletUriHandoff,
} from '@enbox/connect';
import {
  DEFAULT_WALLETS,
  PopupClientTransport,
  PopupWindowClosedError,
  RelayConnectCancelledError,
  discoverWalletConnectServerUrl,
  runRelayConnect,
} from '@enbox/browser';
import { QRCodeSVG } from 'qrcode.react';
import type { PortableDid } from '@enbox/dids';
import { BriandMark } from '../shared/BriandMark';
import { findDirectoryBundle } from '../browser-protocols';
import { moduleDescription, moduleTitle } from '@briand/shared/module-directory';
import { isReservedModule } from '@briand/shared/reserved-modules';
import { getActiveInternalWorkspaceBundle } from '../confidential/vault';
import { InitialTile } from '../shared/ui';
import type { ApprovalReason } from '../wallet-approval';
import './wallet-approval.css';

export interface WalletApprovalRequest {
  appName: string;
  appIcon: string;
  applicationId?: string;
  walletUrl: string;
  relayWalletPath: string;
  permissionRequests: ConnectPermissionRequest[];
  delegatePortableDid?: PortableDid;
  expectedProviderDid?: string;
  requestType?: 'refresh';
  starterHandoffToken?: string;
  renewing: boolean;
  added: string[];
  reason?: ApprovalReason;
}

type Method = 'browser' | 'phone';
type HandshakeOptions = {
  walletUrl: string;
  appName: string;
  appIcon: string;
  applicationId: string;
  clientMetadata: ConnectClientMetadata;
  permissionRequests: ConnectPermissionRequest[];
  delegatePortableDid?: PortableDid;
  requestType?: 'refresh';
  expectedProviderDid?: string;
};

/** The two ways to reach the wallet, swappable in tests. */
export interface ApprovalDeps {
  /** Must open its window synchronously: it runs inside the click. */
  runPopup(options: HandshakeOptions): Promise<ConnectResult | undefined>;
  runRelay: typeof runRelayConnect;
  discoverConnectServerUrl(walletOrigin: string): Promise<string | undefined>;
  isMobile(): boolean;
  storage?: Storage;
}

const defaultDeps = (): ApprovalDeps => ({
  runPopup: options => {
    const transport = new PopupClientTransport({ walletUrl: options.walletUrl });
    const { walletUrl: _, ...request } = options;
    return new ConnectClient({ transport }).connect(request);
  },
  runRelay: runRelayConnect,
  discoverConnectServerUrl: discoverWalletConnectServerUrl,
  isMobile: () =>
    Boolean(window.matchMedia?.('(pointer: coarse)').matches) && Math.min(window.innerWidth, window.innerHeight) < 900,
  storage: (() => {
    try {
      return window.localStorage;
    } catch {
      return undefined;
    }
  })(),
});

// The SDK's own keys, so this dialog and its connect modal remember the same wallet and method.
const LAST_CHOICE = 'enbox:connect:lastChoice';
const SESSION_CHOICES = 'enbox:connect:sessionChoices';
type SessionChoice = { delegateDid: string; providerDid: string; method: Method; walletUrl: string };
const readJson = (storage: Storage | undefined, key: string) => {
  try {
    return JSON.parse(storage?.getItem(key) ?? 'null');
  } catch {
    return null;
  }
};
const validChoice = <T,>(value: T): value is T & { method: Method; walletUrl: string } => {
  const choice = value as { method?: unknown; walletUrl?: unknown } | null;
  return (
    !!choice &&
    (choice.method === 'browser' || choice.method === 'phone') &&
    typeof choice.walletUrl === 'string' &&
    /^https?:\/\//.test(choice.walletUrl)
  );
};

function rememberedRoute(
  storage: Storage | undefined,
  delegateDid?: string,
  providerDid?: string,
): { method: Method; walletUrl: string; providerDid?: string } | undefined {
  if (delegateDid) {
    const choices: unknown = readJson(storage, SESSION_CHOICES);
    const saved = Array.isArray(choices)
      ? [...choices]
          .reverse()
          .find(
            (choice: Partial<SessionChoice>) =>
              validChoice(choice) &&
              choice.delegateDid === delegateDid &&
              (!providerDid || choice.providerDid === providerDid),
          )
      : undefined;
    if (saved) return saved as SessionChoice;
  }
  const last: unknown = readJson(storage, LAST_CHOICE);
  return validChoice(last) ? { method: last.method, walletUrl: last.walletUrl } : undefined;
}

function remember(storage: Storage | undefined, choice: SessionChoice) {
  try {
    storage?.setItem(LAST_CHOICE, JSON.stringify({ method: choice.method, walletUrl: choice.walletUrl }));
    const choices = readJson(storage, SESSION_CHOICES);
    const rest = (Array.isArray(choices) ? choices : []).filter(
      (entry: SessionChoice) => entry?.delegateDid !== choice.delegateDid || entry?.providerDid !== choice.providerDid,
    );
    storage?.setItem(SESSION_CHOICES, JSON.stringify([...rest, choice].slice(-20)));
  } catch {
    /* Remembering the route is a convenience. */
  }
}

function clientMetadata(): ConnectClientMetadata {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return {
    origin: location.origin,
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    language: navigator.language,
    ...(navigator.languages?.length ? { languages: [...navigator.languages] } : {}),
    ...(timezone ? { timezone } : {}),
  };
}

type Access = 'read' | 'save' | 'remove';
interface Collection {
  uri: string;
  label: string;
  description?: string;
  access: Access[];
  isNew: boolean;
}

const ACCESS_LABEL: Record<Access, string> = { read: 'Read', save: 'Save', remove: 'Remove' };
const list = (items: string[]) => new Intl.ListFormat('en', { style: 'long', type: 'conjunction' }).format(items);

/** What each request lets Briand do, by collection; Briand's own records collapse into one row. */
function describeRequest(request: Pick<WalletApprovalRequest, 'permissionRequests' | 'added'>) {
  const collections: Collection[] = [];
  let workspace: Access[] = [];
  for (const permission of request.permissionRequests) {
    const uri = permission.moduleDefinition.module;
    const methods = new Set(
      permission.permissionScopes.flatMap(scope => (scope.interface === 'Records' ? [String(scope.method)] : [])),
    );
    const access: Access[] = [
      ...(['Read', 'Query', 'Subscribe'].some(method => methods.has(method)) ? ['read' as const] : []),
      ...(methods.has('Write') ? ['save' as const] : []),
      ...(methods.has('Delete') ? ['remove' as const] : []),
    ];
    if (getActiveInternalWorkspaceBundle(uri) || isReservedModule(uri)) {
      workspace = [...new Set([...workspace, ...access])];
      continue;
    }
    const bundle = findDirectoryBundle(uri);
    collections.push({
      uri,
      label: bundle ? moduleTitle(bundle) : moduleTitle(permission.moduleDefinition),
      description: bundle ? moduleDescription(bundle) : moduleDescription(permission.moduleDefinition),
      access,
      isNew: request.added.includes(uri),
    });
  }
  collections.sort((a, b) => Number(b.isNew) - Number(a.isNew));
  return { collections, workspace };
}

const isRefreshRequest = (request: Pick<WalletApprovalRequest, 'requestType' | 'delegatePortableDid'>) =>
  request.requestType === 'refresh' || (request.requestType === undefined && Boolean(request.delegatePortableDid));

function headline(request: WalletApprovalRequest, collections: Collection[]) {
  const added = collections.filter(item => item.isNew);
  const names = list(added.map(item => item.label));
  if (!isRefreshRequest(request))
    return {
      title: 'Connect your Enbox Wallet',
      lead: 'Sign in here or scan a QR code with your phone. You’ll choose what Briand can access in your wallet.',
    };
  if (!added.length)
    return {
      title: request.renewing ? 'Renew Briand’s access' : 'Update Briand’s access',
      lead: request.renewing
        ? 'Your Enbox wallet asks you to confirm Briand’s access from time to time. Nothing new is shared.'
        : 'Briand needs your wallet to confirm its access to your workspace. Nothing new is shared.',
    };
  const verbs = [...new Set(added.flatMap(item => item.access))];
  const doing = list(verbs.map(verb => (verb === 'remove' ? 'remove' : verb === 'save' ? 'save' : 'read')));
  return {
    title: `Let Briand use ${names}`,
    lead: `Briand would like to ${doing} records in ${names}.${request.renewing ? ' This also renews the access it already has.' : ''} Your Enbox wallet asks you to confirm.`,
  };
}

type Stage =
  | { name: 'choose' }
  | { name: 'popup' }
  | { name: 'popup-interrupted'; blocked: boolean }
  | { name: 'preparing' }
  | { name: 'qr'; walletUri: string }
  | { name: 'away' }
  | { name: 'claimed' }
  | { name: 'verify'; symbols: readonly ConnectVerificationSymbol[] }
  | { name: 'done' }
  | { name: 'denied' }
  | { name: 'phone-unavailable' }
  | { name: 'error'; message: string; error: unknown };

const REMINT_EARLY_MS = 120_000,
  REMINT_MIN_MS = 10_000;

const ENBOX_WALLET_ORIGINS = new Set(['https://wallet.enbox.id']);

function WalletApprovalDialog({
  request,
  deps,
  onResolve,
  onReject,
}: {
  request: WalletApprovalRequest;
  deps: ApprovalDeps;
  onResolve(result: ConnectResult | undefined): void;
  onReject(error: unknown): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const mobile = useRef(deps.isMobile()).current;
  const route = useRef(
    rememberedRoute(deps.storage, request.delegatePortableDid?.uri, request.expectedProviderDid),
  ).current;
  const walletUrl = route?.walletUrl ?? request.walletUrl;
  const walletName = (() => {
    const origin = new URL(walletUrl).origin;
    if (ENBOX_WALLET_ORIGINS.has(origin) || origin === new URL(request.walletUrl).origin) return 'Enbox Wallet';
    const known = DEFAULT_WALLETS.find(wallet => new URL(wallet.url).origin === origin)?.name;
    return known === 'Enbox' ? 'Enbox Wallet' : (known ?? new URL(walletUrl).hostname);
  })();
  const [method, setMethod] = useState<Method>(route?.method ?? 'browser');
  const [stage, setStage] = useState<Stage>(method === 'phone' ? { name: 'preparing' } : { name: 'choose' });
  const settled = useRef(false);
  const mounted = useRef(true);
  const popupGen = useRef(0);
  const phoneGen = useRef(0);
  const relay = useRef<{ active: boolean; cancel(): void; cancelled: Promise<never> } | undefined>(undefined);
  const handshakeReady = useRef(false);
  const remint = useRef<{ timer?: ReturnType<typeof setTimeout>; at?: number }>({});
  const { collections, workspace } = describeRequest(request);
  const { title, lead } = headline(request, collections);
  const [showAll, setShowAll] = useState(false);
  const shown =
    showAll || collections.length <= 4
      ? collections
      : collections.filter(item => item.isNew).length
        ? collections.filter(item => item.isNew)
        : collections.slice(0, 3);
  const hidden = collections.length - shown.length;
  const handshake: Omit<HandshakeOptions, 'clientMetadata'> = {
    walletUrl,
    appName: request.appName,
    appIcon: request.appIcon,
    applicationId: request.applicationId ?? location.origin,
    permissionRequests: request.permissionRequests,
    ...(request.delegatePortableDid ? { delegatePortableDid: request.delegatePortableDid } : {}),
    ...(isRefreshRequest(request) ? { requestType: 'refresh' as const } : {}),
    ...((request.expectedProviderDid ?? route?.providerDid)
      ? { expectedProviderDid: request.expectedProviderDid ?? route?.providerDid }
      : {}),
  };

  const clearRemint = () => {
    clearTimeout(remint.current.timer);
    remint.current = {};
  };
  const stopRelay = () => {
    phoneGen.current++;
    relay.current?.cancel();
    relay.current = undefined;
    handshakeReady.current = false;
    clearRemint();
  };
  const settle = (finish: () => void) => {
    if (settled.current) return;
    settled.current = true;
    stopRelay();
    finish();
  };
  const cancel = () => settle(() => onReject(new Error('[@enbox/browser] Connect cancelled.')));
  const succeed = (result: ConnectResult, via: Method) => {
    const delegateDid = result.delegatePortableDid?.uri;
    if (delegateDid) {
      remember(deps.storage, { delegateDid, providerDid: result.connectedDid, method: via, walletUrl });
    }
    setStage({ name: 'done' });
    setTimeout(() => settle(() => onResolve(result)), 1100);
  };
  const failed = (error: unknown) =>
    setStage({
      name: 'error',
      error,
      message: /timed out/i.test(error instanceof Error ? error.message : '')
        ? 'That took too long, so we stopped for safety.'
        : 'Something went wrong while reaching your wallet.',
    });

  async function startPhone() {
    stopRelay();
    const gen = phoneGen.current;
    setMethod('phone');
    setStage({ name: 'preparing' });
    const origin = new URL(walletUrl).origin;
    const connectServerUrl = await deps.discoverConnectServerUrl(origin).catch(() => undefined);
    if (settled.current || !mounted.current || phoneGen.current !== gen) return;
    if (!connectServerUrl) {
      setStage({ name: 'phone-unavailable' });
      return;
    }
    let cancelSession!: () => void;
    const session = {
      active: true,
      cancel: () => cancelSession(),
      cancelled: new Promise<never>((_, reject) => {
        cancelSession = () => {
          if (session.active) {
            session.active = false;
            reject(new RelayConnectCancelledError());
          }
        };
      }),
    };
    session.cancelled.catch(() => undefined);
    relay.current = session;
    const live = () => session.active && !settled.current && mounted.current && phoneGen.current === gen;
    try {
      const targetWalletUrl = new URL(request.relayWalletPath, origin);
      if (request.starterHandoffToken) {
        targetWalletUrl.searchParams.set('st', request.starterHandoffToken);
      }
      const result = await deps.runRelay({
        ...handshake,
        connectServerUrl,
        walletUri: targetWalletUrl.toString(),
        clientMetadata: clientMetadata(),
        cancelled: session.cancelled,
        onWalletUriReady: (handoff: WalletUriHandoff) => {
          if (!live()) return;
          setStage({ name: 'qr', walletUri: handoff.walletUri });
          // Codes expire on the relay; mint a fresh one shortly before, unless the wallet already started verification.
          const delay = Math.max(REMINT_MIN_MS, handoff.expiresIn * 1000 - REMINT_EARLY_MS);
          clearRemint();
          remint.current = {
            at: Date.now() + delay,
            timer: setTimeout(() => {
              if (live() && !handshakeReady.current) void startPhone();
            }, delay),
          };
        },
        onClaimed: () => {
          if (live() && !handshakeReady.current) {
            clearRemint();
            setStage({ name: 'claimed' });
          }
        },
        onVerificationReady: (symbols: readonly ConnectVerificationSymbol[]) => {
          if (!live()) return;
          clearRemint();
          handshakeReady.current = true;
          setStage({ name: 'verify', symbols });
        },
      });
      if (!live()) return;
      if (result) succeed(result, 'phone');
      else setStage({ name: 'denied' });
    } catch (error) {
      if (!live() || error instanceof RelayConnectCancelledError) return;
      failed(error);
    }
  }

  // Runs inside the click, so the browser lets the wallet window open.
  function startPopup() {
    stopRelay();
    setMethod('browser');
    const gen = ++popupGen.current;
    setStage({ name: 'popup' });
    let pending: Promise<ConnectResult | undefined>;
    try {
      pending = deps.runPopup({ ...handshake, clientMetadata: clientMetadata() });
    } catch (error) {
      if (popupGen.current === gen) popupFailure(error);
      return;
    }
    pending.then(
      result => {
        if (popupGen.current === gen && !settled.current && mounted.current) {
          if (result) succeed(result, 'browser');
          else setStage({ name: 'denied' });
        }
      },
      error => {
        if (popupGen.current === gen && mounted.current) popupFailure(error);
      },
    );
  }
  function popupFailure(error: unknown) {
    if (settled.current) return;
    const blocked = error instanceof Error && /popup blocked/i.test(error.message);
    if (blocked || error instanceof PopupWindowClosedError) setStage({ name: 'popup-interrupted', blocked });
    else failed(error);
  }
  const chooseMethod = (next: Method) => {
    if (next === method && stage.name !== 'popup-interrupted' && stage.name !== 'phone-unavailable') return;
    if (next === 'phone') void startPhone();
    else {
      stopRelay();
      setMethod('browser');
      setStage({ name: 'choose' });
    }
  };

  useEffect(() => {
    mounted.current = true;
    const element = dialog.current!;
    if (!element.open) element.showModal();
    // Start on the question, not the close button, so nothing looks pre-selected.
    element.querySelector<HTMLElement>('#wallet-approval-title')?.focus();
    if (method === 'phone') void startPhone();
    // A backgrounded tab throttles timers; check the code's deadline when the user comes back.
    const onVisible = () => {
      if (
        document.visibilityState === 'visible' &&
        remint.current.at &&
        Date.now() >= remint.current.at &&
        !handshakeReady.current
      )
        void startPhone();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      mounted.current = false;
      popupGen.current++;
      document.removeEventListener('visibilitychange', onVisible);
      stopRelay();
    };
    // Runs once: the session lives as long as the dialog.
  }, []);

  const finished = stage.name === 'done';
  const approving = !['done', 'denied', 'error'].includes(stage.name);
  const where = mobile ? { browser: 'This phone', phone: 'QR code' } : { browser: 'This browser', phone: 'Your phone' };

  return (
    <dialog
      ref={dialog}
      className="wallet-approval"
      aria-labelledby="wallet-approval-title"
      aria-describedby="wallet-approval-lead"
      onCancel={event => {
        event.preventDefault();
        if (!finished) cancel();
      }}
    >
      <header className="wallet-approval-head">
        <BriandMark className="wallet-approval-mark" />
        <div>
          <p className="wallet-approval-eyebrow">Briand asks</p>
          <h2 id="wallet-approval-title" tabIndex={-1}>
            {title}
          </h2>
        </div>
        {!finished && (
          <button type="button" className="wallet-approval-close" aria-label="Not now" onClick={cancel}>
            <X size={18} />
          </button>
        )}
      </header>
      <p id="wallet-approval-lead" className="wallet-approval-lead">
        {lead}
      </p>

      {request.reason && (request.reason.said || request.reason.purpose) && (
        <figure className="wallet-approval-reason">
          <MessageSquareQuote size={16} aria-hidden="true" />
          {request.reason.said ? (
            <blockquote>
              <span>You asked</span>“
              {request.reason.said.length > 160
                ? request.reason.said.slice(0, 157).trimEnd() + '…'
                : request.reason.said}
              ”
            </blockquote>
          ) : (
            <p>
              <span>For</span>
              {request.reason.purpose}
            </p>
          )}
        </figure>
      )}

      {(collections.length > 0 || workspace.length > 0) && (
        <section className="wallet-approval-access" aria-label="What Briand can do">
          <ul>
            {shown.map(item => (
              <li key={item.uri} className={item.isNew ? 'is-new' : undefined}>
                <InitialTile label={item.label} hueKey={item.uri} />
                <div className="wallet-approval-collection">
                  <strong>
                    {item.label}
                    {item.isNew && <em>New</em>}
                  </strong>
                  {item.description && <small>{item.description}</small>}
                </div>
                <AccessChips access={item.access} />
              </li>
            ))}
            {hidden > 0 && (
              <li className="wallet-approval-more">
                <button type="button" onClick={() => setShowAll(true)}>
                  {`and ${hidden} ${hidden === 1 ? 'collection' : 'collections'} Briand already uses`}
                </button>
              </li>
            )}
            {workspace.length > 0 && (showAll || !collections.some(item => item.isNew)) && (
              <li className="wallet-approval-workspace">
                <BriandMark className="wallet-approval-workspace-mark" />
                <div className="wallet-approval-collection">
                  <strong>Briand’s workspace</strong>
                  <small>Your chats, memories, apps and settings.</small>
                </div>
                <AccessChips access={workspace} />
              </li>
            )}
          </ul>
          <p className="wallet-approval-assurance">
            <Lock size={13} aria-hidden="true" />
            Your data lives in your Enbox Node. Briand can read and update only the collections you approve, and you can
            revoke access in Enbox Wallet anytime.
          </p>
        </section>
      )}

      <section className="wallet-approval-method" aria-label={`Approve in ${walletName}`}>
        {approving && (
          <div className="wallet-approval-tabs" role="tablist" aria-label="How to approve">
            <button
              type="button"
              role="tab"
              aria-selected={method === 'browser'}
              onClick={() => chooseMethod('browser')}
            >
              <Laptop size={15} />
              {where.browser}
            </button>
            <button type="button" role="tab" aria-selected={method === 'phone'} onClick={() => chooseMethod('phone')}>
              <Smartphone size={15} />
              {where.phone}
            </button>
          </div>
        )}
        <div className="wallet-approval-stage" aria-live="polite">
          <StageView
            stage={stage}
            walletName={walletName}
            mobile={mobile}
            isInitial={!isRefreshRequest(request)}
            onPopup={startPopup}
            onPhone={() => void startPhone()}
            onAway={() =>
              setTimeout(() => {
                if (relay.current?.active && !handshakeReady.current)
                  setStage(current => (current.name === 'qr' ? { name: 'away' } : current));
              }, 0)
            }
            onRetry={() => (method === 'phone' ? void startPhone() : setStage({ name: 'choose' }))}
            onClose={() => settle(() => (stage.name === 'error' ? onReject(stage.error) : onResolve(undefined)))}
            added={list(collections.filter(item => item.isNew).map(item => item.label))}
          />
        </div>
      </section>
      {approving && (
        <footer className="wallet-approval-foot">
          <button type="button" className="button ghost" onClick={cancel}>
            Not now
          </button>
        </footer>
      )}
    </dialog>
  );
}

function AccessChips({ access }: { access: Access[] }) {
  return (
    <span
      className="wallet-approval-chips"
      aria-label={`Can ${list(access.map(item => ACCESS_LABEL[item].toLowerCase()))}`}
    >
      {access.map(item => (
        <span key={item} className={`chip-${item}`}>
          {ACCESS_LABEL[item]}
        </span>
      ))}
    </span>
  );
}

function StageView({
  stage,
  walletName,
  mobile,
  isInitial,
  added,
  onPopup,
  onPhone,
  onAway,
  onRetry,
  onClose,
}: {
  stage: Stage;
  walletName: string;
  mobile: boolean;
  isInitial?: boolean;
  added: string;
  onPopup(): void;
  onPhone(): void;
  onAway(): void;
  onRetry(): void;
  onClose(): void;
}) {
  const surface = mobile ? 'tab' : 'window';
  const busy = (caption: string, detail?: ReactNode) => (
    <div className="stage-busy">
      <LoaderCircle size={22} className="spin" aria-hidden="true" />
      <p className="stage-caption">{caption}</p>
      {detail && <p className="stage-detail">{detail}</p>}
    </div>
  );
  switch (stage.name) {
    case 'choose':
      return (
        <div className="stage-choose">
          <p className="stage-detail">
            {mobile
              ? `${walletName} opens in a new tab. Approve there, then come back.`
              : `${walletName} opens in a small window. Approve there and you’ll be right back.`}
          </p>
          <button type="button" className="button primary" onClick={onPopup}>
            Open {walletName} <ArrowUpRight size={15} />
          </button>
        </div>
      );
    case 'popup':
      return busy(
        `Finish in the ${walletName} ${surface}`,
        <>
          We’ll carry on here as soon as you approve.{' '}
          <button type="button" className="text-button" onClick={onPopup}>
            Reopen the {surface}
          </button>
        </>,
      );
    case 'popup-interrupted':
      return (
        <div className="stage-choose">
          <p className="stage-caption">
            {stage.blocked
              ? `Your browser blocked the ${walletName} ${surface}.`
              : `The ${walletName} ${surface} was closed.`}
          </p>
          <button type="button" className="button primary" onClick={onPopup}>
            {stage.blocked ? 'Open it now' : `Reopen the ${surface}`} <ArrowUpRight size={15} />
          </button>
        </div>
      );
    case 'preparing':
      return busy('Getting QR code ready…');
    case 'qr':
      return mobile ? (
        <div className="stage-qr is-mobile">
          <a
            className="button primary"
            href={stage.walletUri}
            target="_blank"
            rel="noopener noreferrer"
            onClick={onAway}
          >
            Continue in {walletName} <ArrowUpRight size={15} />
          </a>
          <p className="stage-detail">Approve there, then match the 3 symbols shown here.</p>
          <div className="stage-divider">or scan with another phone</div>
          <QrCode value={stage.walletUri} label={`Open ${walletName}`} onOpen={onAway} />
        </div>
      ) : (
        <div className="stage-qr">
          <QrCode value={stage.walletUri} label={`Open ${walletName} on this device`} onOpen={onAway} />
          <div>
            <p className="stage-caption">Scan with your phone’s camera</p>
            <p className="stage-detail">
              {walletName} opens on your phone. Match the 3 symbols shown here in {walletName}, then approve. You can
              also click the QR code to open {walletName} here.
            </p>
          </div>
        </div>
      );
    case 'away':
      return busy(
        `Finish in ${walletName}`,
        <>
          Approve in the tab that just opened, and match the 3 symbols that appear here.{' '}
          <button type="button" className="text-button" onClick={onPhone}>
            Start over
          </button>
        </>,
      );
    case 'claimed':
      return busy(
        `Request received. Approve in ${walletName}`,
        'Waiting for your wallet to start symbol verification…',
      );
    case 'verify':
      return <VerificationSymbols walletName={walletName} symbols={stage.symbols} />;
    case 'done':
      return (
        <div className="stage-done">
          <span className="stage-check">
            <Check size={22} />
          </span>
          <p className="stage-caption">
            {isInitial
              ? 'Connected! Setting up your workspace…'
              : added
                ? `Done. Briand can now use ${added}.`
                : 'Done. Briand’s access is renewed.'}
          </p>
        </div>
      );
    case 'denied':
      return (
        <div className="stage-choose">
          <p className="stage-caption">No problem. Nothing was shared.</p>
          <div className="stage-actions">
            <button type="button" className="button secondary" onClick={onRetry}>
              Try again
            </button>
            <button type="button" className="button ghost" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      );
    case 'phone-unavailable':
      return (
        <div className="stage-choose">
          <p className="stage-caption">{walletName} can’t approve by phone right now.</p>
          <p className="stage-detail">Approve in this browser instead, or try again in a moment.</p>
          <div className="stage-actions">
            <button type="button" className="button primary" onClick={onPopup}>
              Use this browser
            </button>
            <button type="button" className="button ghost" onClick={onPhone}>
              Try again
            </button>
          </div>
        </div>
      );
    case 'error':
      return (
        <div className="stage-choose">
          <p className="stage-caption">{stage.message}</p>
          <div className="stage-actions">
            <button type="button" className="button secondary" onClick={onRetry}>
              Try again
            </button>
            <button type="button" className="button ghost" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      );
  }
}

function QrCode({ value, label, onOpen }: { value: string; label: string; onOpen(): void }) {
  return (
    <a
      className="stage-qr-code"
      href={value}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={label}
      onClick={onOpen}
    >
      <QRCodeSVG value={value} size={184} level="M" fgColor="#1c1f33" bgColor="transparent" />
    </a>
  );
}

function VerificationSymbols({
  walletName,
  symbols,
}: {
  walletName: string;
  symbols: readonly ConnectVerificationSymbol[];
}) {
  return (
    <div className="stage-verify">
      <p className="stage-caption">Match these 3 symbols in {walletName}</p>
      <ul className="verify-symbols" aria-label="Verification symbols">
        {symbols.map(symbol => (
          <li key={symbol.id} className="verify-symbol">
            <span className="verify-emoji" aria-hidden="true">
              {symbol.emoji}
            </span>
            <span className="verify-label">{symbol.label}</span>
          </li>
        ))}
      </ul>
      <p className="stage-detail">Select the matching 3 symbols in {walletName} to confirm it’s you approving.</p>
    </div>
  );
}

/** Opens the dialog and settles like the SDK's connect modal: credentials, `undefined` when the wallet declined, or a rejection when the user cancels. */
export function requestWalletApproval(
  request: WalletApprovalRequest,
  overrides: Partial<ApprovalDeps> = {},
): Promise<ConnectResult | undefined> {
  return new Promise((resolve, reject) => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const close = (finish: () => void) => {
      setTimeout(() => {
        root.unmount();
        host.remove();
      }, 0);
      finish();
    };
    root.render(
      <WalletApprovalDialog
        request={request}
        deps={{ ...defaultDeps(), ...overrides }}
        onResolve={result => close(() => resolve(result))}
        onReject={error => close(() => reject(error))}
      />,
    );
  });
}
