'use client';

import React, { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { getNimiShell } from '@nimiplatform/app-shell';
import { initDesktopNimiShell, waitForDesktopWorkspaceReady } from '../../../nimi-desktop/shell-bootstrap';
import type {} from './nimi-app-shell';

function subscribeShell(listener: () => void): () => void {
  if (typeof document === 'undefined') return () => {};
  document.addEventListener('nimi:ready', listener);
  document.addEventListener('nimi:state-change', listener);
  document.addEventListener('nimi:scope-change', listener);
  return () => {
    document.removeEventListener('nimi:ready', listener);
    document.removeEventListener('nimi:state-change', listener);
    document.removeEventListener('nimi:scope-change', listener);
  };
}

function isRuntimeConnected(): boolean {
  return getNimiShell()?.snapshot.runtime.status === 'connected';
}

function ProjectWorkspace({ children, language }: { children: ReactNode; language: 'en' | 'zh' }) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<'starting' | 'ready' | 'failed'>('starting');
  useEffect(() => {
    let current = true;
    setState('starting');
    void waitForDesktopWorkspaceReady().then(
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
  initDesktopNimiShell();
  const connected = useSyncExternalStore(subscribeShell, isRuntimeConnected, () => false);
  const language = typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="od-nimi-desktop-bar">
        <nimi-status-pill variant="compact" align="end" />
      </div>
      {connected
        ? <ProjectWorkspace language={language}>{children}</ProjectWorkspace>
        : <p role="status" className="p-4 text-sm opacity-75">{language === 'zh' ? '正在连接 Nimi 运行时…' : 'Connecting to Nimi runtime…'}</p>}
    </div>
  );
}
