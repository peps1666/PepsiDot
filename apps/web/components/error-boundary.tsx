import { Component, type ReactNode } from 'react';

export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  render() {
    if (!this.state.failed) return this.props.children;
    return <main className="page-inner">
      <h1>工作台暂时无法显示</h1>
      <button type="button" className="primary" onClick={() => location.reload()}>重新加载工作台</button>
    </main>;
  }
}
