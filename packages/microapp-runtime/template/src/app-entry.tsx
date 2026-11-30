import React, { useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import App from './App';
import { configureBridge, hasCustomWalletUi, notifyRecordsChanged, notifyWalletState, type BridgeHost } from './bridge';

export interface MountedApp {
  updateWalletState: (state: unknown) => void;
  notifyRecordsChanged: (module?: string, path?: string) => void;
  unmount: () => void;
}

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode; onError: (message: string) => void },
  { error?: string }
> {
  state: { error?: string } = {};

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : 'The app could not render.' };
  }

  componentDidCatch(error: unknown) {
    this.props.onError(error instanceof Error ? error.message : 'The app could not render.');
  }

  render() {
    if (this.state.error) {
      return (
        <main role="alert" style={{ padding: 24 }}>
          <p>{this.state.error}</p>
        </main>
      );
    }
    return this.props.children;
  }
}

function RenderNotifier({
  container,
  onRendered,
  children,
}: {
  container: HTMLElement;
  onRendered?: (visible: boolean, handlesWallet: boolean) => void;
  children: React.ReactNode;
}) {
  useEffect(() => {
    onRendered?.(container.hasChildNodes(), hasCustomWalletUi());
  });
  return <>{children}</>;
}

export function mountApp(container: HTMLElement, host: BridgeHost): MountedApp {
  configureBridge(host);
  let failed = false;
  let root: Root | undefined = createRoot(container);

  const handleError = (message: string) => {
    failed = true;
    host.onError?.(message);
  };
  const handleRendered = (visible: boolean, handlesWallet: boolean) => {
    if (!failed) host.onRendered?.(visible, handlesWallet);
  };

  root.render(
    <AppErrorBoundary onError={handleError}>
      <RenderNotifier container={container} onRendered={handleRendered}>
        <App />
      </RenderNotifier>
    </AppErrorBoundary>,
  );

  return {
    updateWalletState(state: unknown) {
      notifyWalletState(state);
    },
    notifyRecordsChanged(module?: string, path?: string) {
      notifyRecordsChanged(module, path);
    },
    unmount() {
      root?.unmount();
      root = undefined;
    },
  };
}
