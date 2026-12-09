import React from 'react';

export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error: error || new Error('Unexpected UI error') };
  }

  componentDidCatch(error, info) {
    console.error('[ErrorBoundary] Uncaught render error:', error, info?.componentStack);
  }

  handleReset = () => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const isInline = this.props.variant === 'inline';
    const message = error?.message || 'Something went wrong while rendering this view.';

    return (
      <div
        role="alert"
        className={
          isInline
            ? 'flex h-full w-full items-center justify-center p-6'
            : 'flex h-screen w-screen items-center justify-center bg-[var(--bg-surface)] p-6 text-[var(--text-primary)]'
        }
      >
        <div className="ch-card w-full max-w-md rounded-[var(--radius-xl)] p-6 text-left">
          <h2 className="text-sm font-bold tracking-wide text-[var(--status-danger)]">
            Display error recovered
          </h2>
          <p className="mt-2 text-xs leading-5 text-[var(--text-secondary)]">
            A rendering error occurred. Your chats and data are safe.
          </p>
          <pre className="mt-3 max-h-28 overflow-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-2.5 text-[11px] text-[var(--status-danger)] whitespace-pre-wrap break-words">
            {message}
          </pre>
          <div className="mt-4 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={this.handleReset}
              className="app-pill rounded-xl px-3 py-1.5 text-xs font-semibold cursor-pointer"
            >
              Try again
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-xl bg-[var(--accent-indigo)] px-3 py-1.5 text-xs font-semibold text-white keep-white hover:brightness-110 cursor-pointer"
            >
              Reload app
            </button>
          </div>
        </div>
      </div>
    );
  }
}
