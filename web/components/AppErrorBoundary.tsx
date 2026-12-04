import { Component, type ReactNode } from "react";

export class AppErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed) {
      return <main role="alert" className="p-6"><p>Something went wrong.</p><button type="button" onClick={() => window.location.reload()}>Reload</button></main>;
    }
    return this.props.children;
  }
}

