import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { applyThemeToDocument, DEFAULT_NYXO_THEME } from './lib/theme';
import './index.css';

applyThemeToDocument(DEFAULT_NYXO_THEME);

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
);
