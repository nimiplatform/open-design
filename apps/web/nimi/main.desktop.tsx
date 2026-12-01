import React, { Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../src/i18n';
import { AnalyticsProvider } from '../src/analytics/provider';
import { DesktopSession } from './desktop-session';
import '@excalidraw/excalidraw/index.css';
import './styles.css';
import '../src/index.css';
import '../src/styles/home/index.css';

const App = lazy(() => import('../src/App').then(({ App }) => ({ default: App })));
createRoot(document.getElementById('root')!).render(
  <DesktopSession><I18nProvider><AnalyticsProvider><Suspense><App /></Suspense></AnalyticsProvider></I18nProvider></DesktopSession>
);
