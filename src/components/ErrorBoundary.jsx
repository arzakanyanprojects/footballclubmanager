import { Component } from 'react';

// Reports the page's own errors to the diagnostics log (main process), nothing else: the page behaves exactly as
// without it (an error in rendering leaves the same empty page React shows by default). Never shows anything.
let sent = 0;
function report(kind, message, stack) {
  try {
    if (sent >= 20) return; // a runaway error loop must not flood the main process
    sent += 1;
    window.fc?.reportUiError?.({ kind, message, stack });
  } catch {
    /* reporting never breaks the page */
  }
}

export default class ErrorBoundary extends Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error, info) {
    report('render', error?.message, `${error?.stack || ''}\n${info?.componentStack || ''}`);
  }

  componentDidMount() {
    this.onError = (e) => report('window', e?.error?.message || e?.message, e?.error?.stack);
    this.onRejection = (e) => report('rejection', e?.reason?.message || String(e?.reason ?? ''), e?.reason?.stack);
    window.addEventListener('error', this.onError);
    window.addEventListener('unhandledrejection', this.onRejection);
  }

  componentWillUnmount() {
    window.removeEventListener('error', this.onError);
    window.removeEventListener('unhandledrejection', this.onRejection);
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}
