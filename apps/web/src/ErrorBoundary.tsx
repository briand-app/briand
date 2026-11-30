import { Component, type ErrorInfo, type ReactNode } from 'react';
import { BriandMark } from './BriandMark';

interface State {
  error?: string;
}

/** Catches unexpected render failures with a calm, branded recovery screen. */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = {};

  static getDerivedStateFromError(error: Error): State {
    const clean = (error?.message || 'Unexpected display error').replace(/\s+/g, ' ').trim().slice(0, 240);
    return { error: clean };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Briand UI error:', error?.message || 'unknown', info?.componentStack?.slice(0, 200));
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <main className="error-boundary">
        <section className="error-boundary-card" role="alert">
          <BriandMark mood="sleepy" size={88} />
          <h1>Something went wrong on this screen</h1>
          <p>Your chats and data in your Enbox Node are safe. Reloading usually fixes it.</p>
          <button type="button" className="button primary" onClick={() => location.reload()}>
            Reload Briand
          </button>
          <details className="error-boundary-details">
            <summary>Technical details</summary>
            <code>{this.state.error}</code>
          </details>
        </section>
      </main>
    );
  }
}
