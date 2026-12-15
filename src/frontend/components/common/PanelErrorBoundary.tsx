import React from 'react';

type Props = { children: React.ReactNode };
type State = { hasError: boolean };

export class PanelErrorBoundary extends React.Component<Props, State> {
  state: State = { hasError: false };

  static getDerivedStateFromError(): State { return { hasError: true }; }

  componentDidCatch(error: Error) {
    console.error('[Frontend] Panel render failed:', error.message);
  }

  render() {
    if (this.state.hasError) {
      return <section className="rounded-xl border border-red-200 bg-red-50 p-5">
        <p className="font-semibold text-red-800">Không thể hiển thị dữ liệu.</p>
        <p className="mt-2 text-sm text-red-700">Các chức năng khác vẫn hoạt động.</p>
        <button type="button" className="mt-4 rounded-lg border bg-white px-4 py-2 text-sm" onClick={() => this.setState({ hasError: false })}>Thử lại</button>
      </section>;
    }
    return this.props.children;
  }
}
