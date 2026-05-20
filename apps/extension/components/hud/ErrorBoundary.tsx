import { Component, type ErrorInfo, type ReactNode } from 'react';
import { track } from '@/lib/telemetry';

interface Props {
  /** Human-readable name of the wrapped section, e.g. "TabGrid". Sent to telemetry. */
  section: string;
  children: ReactNode;
}

interface State {
  err: Error | null;
}

/**
 * Scoped error boundary so one section crashing doesn't blank the whole HUD.
 * Catches render errors in the subtree, shows a small inline message with a
 * reload button, and fires an `error.boundary` telemetry event.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { err: null };

  static getDerivedStateFromError(err: Error): State {
    return { err };
  }

  componentDidCatch(err: Error, info: ErrorInfo) {
    track('error.boundary', {
      section: this.props.section,
      message: err.message.slice(0, 120),
      component_stack: (info.componentStack ?? '').split('\n')[1]?.trim().slice(0, 80) ?? '',
    });
    // Surface in DevTools too - easier to debug while developing.
    console.error(`[tabflow] ${this.props.section} crashed:`, err, info);
  }

  reset = () => this.setState({ err: null });

  render() {
    if (this.state.err) {
      return (
        <div
          className="rounded-lg flex items-center justify-between gap-2 mx-3 my-2 px-3 py-2"
          style={{
            background: 'rgba(255,100,80,0.06)',
            border: '1px solid rgba(255,100,80,0.18)',
          }}
        >
          <div className="flex flex-col min-w-0">
            <span className="text-[11px] font-medium" style={{ color: 'rgba(255,140,120,0.9)' }}>
              {this.props.section} hit an error
            </span>
            <span className="text-[10px] text-white/35 truncate" title={this.state.err.message}>
              {this.state.err.message}
            </span>
          </div>
          <button
            onClick={this.reset}
            className="shrink-0 text-[10px] px-2 py-1 rounded border border-white/10 text-white/55 hover:bg-white/[0.08] hover:text-white/85 transition-colors"
          >
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
