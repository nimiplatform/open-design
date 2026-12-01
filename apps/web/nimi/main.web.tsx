import React, { lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { createWebNimiAppSession, type NimiRemoteAppConfig } from '@nimiplatform/kit/auth/app/web';
import { NimiAppAccessGate, NimiAppSessionProvider } from '@nimiplatform/kit/auth/app';
import { NimiThemeProvider, TooltipProvider } from '@nimiplatform/kit/ui';
import './styles.css';
import './companion.css';

declare const __NIMI_APP_WEB_CONFIG__: NimiRemoteAppConfig;
const language = navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
const session = createWebNimiAppSession({ ...__NIMI_APP_WEB_CONFIG__, language });
const Companion = lazy(() => import('./companion').then(({ OpenDesignCompanion }) => ({ default: OpenDesignCompanion })));
const root = createRoot(document.getElementById('root')!);
root.render(<NimiThemeProvider accentPack="nimi-accent"><TooltipProvider>
  <NimiAppSessionProvider session={session}>
    <NimiAppAccessGate title="OpenDesign" language={language} retainWebView webApp={{ iconUrl: '/app-icon.png' }}>
      {view => <Suspense><Companion key={view.viewKey}/></Suspense>}
    </NimiAppAccessGate>
  </NimiAppSessionProvider>
</TooltipProvider></NimiThemeProvider>);
void session.start();
if (import.meta.hot) import.meta.hot.dispose(() => { session.dispose(); root.unmount(); });
