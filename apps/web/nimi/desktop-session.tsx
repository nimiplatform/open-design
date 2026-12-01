'use client';

import React, { useEffect, useState, type ReactNode } from 'react';
import { createDesktopNimiAppSession } from '@nimiplatform/kit/auth/app/desktop';
import { NimiAppSessionProvider, NimiAppAccessGate } from '@nimiplatform/kit/auth/app';
import { installNimiShellRuntimeBridge, invokeShell } from '@nimiplatform/kit/shell/renderer/bridge';
import { NimiThemeProvider, TooltipProvider } from '@nimiplatform/kit/ui';
import { NimiAppChrome } from '@nimiplatform/kit/ui/app-chrome';
import manifest from '../../../package.json';

installNimiShellRuntimeBridge();
const session = createDesktopNimiAppSession();
void session.start();

function ProjectWorkspace({ children, language }: { children: ReactNode; language: 'en' | 'zh' }) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<'starting' | 'ready' | 'failed'>('starting');
  useEffect(() => {
    let current = true;
    setState('starting');
    void invokeShell('open-design.workspace.ready').then(
      () => { if (current) setState('ready'); },
      () => { if (current) setState('failed'); },
    );
    return () => { current = false; };
  }, [attempt]);
  if (state === 'starting') return <p role="status">{language === 'zh' ? '正在打开项目工作区…' : 'Opening the project workspace…'}</p>;
  if (state === 'failed') return <div role="alert"><p>{language === 'zh' ? '项目工作区暂不可用。' : 'The project workspace is unavailable.'}</p><button onClick={() => setAttempt(n => n + 1)}>{language === 'zh' ? '重新检查' : 'Check again'}</button></div>;
  return <div className="od-nimi-workspace min-h-0 flex-1">{children}</div>;
}

export function DesktopSession({ children }: { children: ReactNode }) {
  const language = navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
  return <NimiThemeProvider accentPack="nimi-accent"><TooltipProvider><NimiAppSessionProvider session={session}>
    <div className="flex h-full min-h-0 flex-col">
      <NimiAppChrome metadata={{ name: 'OpenDesign', version: manifest.version, license: manifest.license }} locale={language}/>
      <NimiAppAccessGate title="OpenDesign" language={language}>{() => <ProjectWorkspace language={language}>{children}</ProjectWorkspace>}</NimiAppAccessGate>
    </div>
  </NimiAppSessionProvider></TooltipProvider></NimiThemeProvider>;
}
