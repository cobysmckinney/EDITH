import React from 'react';
import { reportRendererError } from './error-report.js';

// Keeps an error in one part of the window inside that part (#771). Without
// it React unmounts the whole page and the window goes blank, with nothing
// to reload it: the renderer process lives on, so main never notices.
// area names the part in the report (names only, ./error-report.js); a new
// resetKey (another chat, another page) or Reload view shows it again.
export class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { failed: false, attempt: 0 };
    this.reload = this.reload.bind(this);
  }

  static getDerivedStateFromError() { return { failed: true }; }

  componentDidCatch(error, info) {
    reportRendererError({ kind: 'component', area: this.props.area, error, componentStack: info?.componentStack });
  }

  componentDidUpdate(previous) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }

  reload() { this.setState(state => ({ failed: false, attempt: state.attempt + 1 })); }

  render() {
    if (this.state.failed) {
      return <div className={`view-error${this.props.overlay ? ' view-error-overlay' : ''}`} role="alert" data-area={this.props.area}>
        <p>This part of Wingman hit an error.</p>
        <button type="button" className="outline-button small-button" onClick={this.reload}>Reload view</button>
      </div>;
    }
    return <React.Fragment key={this.state.attempt}>
      <TestFault area={this.props.area} />
      {this.props.children}
    </React.Fragment>;
  }
}

// The desktop smoke test (test/desktop-smoke.js) sets this global to an
// area's name to make that part fail while it renders. Nothing else sets it.
function TestFault({ area }) {
  if (globalThis.window?.__wingmanTestFault === area) throw new Error('Test fault: the desktop smoke test made this view fail');
  return null;
}
