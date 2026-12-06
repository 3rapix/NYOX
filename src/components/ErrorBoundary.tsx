import { Component, type ErrorInfo, type ReactNode } from 'react';
import { getSavedLang, t } from '../lib/i18n';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Unhandled UI error:', error, info.componentStack);
  }

  render() {
    if (this.state.hasError) {
      const lang = getSavedLang();
      return (
        <div className="flex min-h-screen flex-col items-center justify-center bg-black px-6 text-center text-white">
          <div className="max-w-sm space-y-5">
            <h1 className="text-xl font-bold text-white">
              {t(lang, 'حصلت مشكلة في الصفحة', 'Something went wrong')}
            </h1>
            <p className="text-sm text-neutral-400">
              {t(lang, 'حدّث الصفحة وجرّب تاني.', 'Please refresh the page and try again.')}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex min-h-[44px] items-center justify-center rounded-[10px] bg-white px-6 py-2.5 text-sm font-bold text-black transition hover:bg-neutral-200"
            >
              {t(lang, 'تحديث الصفحة', 'Refresh Page')}
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
