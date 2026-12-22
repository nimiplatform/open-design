'use client';

import React, { useEffect, useState, type ReactNode } from 'react';
import {
  getNimiShell,
  waitForNimiShell,
  type NimiAppSessionSnapshot,
  type NimiShellElement,
} from '@nimiplatform/app-shell';
import { initDesktopNimiShell, waitForDesktopWorkspaceReady } from '../../../nimi-desktop/shell-bootstrap';
import {
  createInitialNimiViewLifecycleState,
  reduceNimiRevoked,
  reduceNimiScopeChange,
  reduceNimiSnapshot,
  type NimiScopeChangeEventDetail,
} from './shell-lifecycle';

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
  const [lifecycle, setLifecycle] = useState(() =>
    createInitialNimiViewLifecycleState(getNimiShell()?.snapshot),
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const controller = new AbortController();
    const { signal } = controller;
    const attachedShells = new WeakSet<EventTarget>();

    const onSnapshotEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ readonly snapshot?: NimiAppSessionSnapshot }>).detail;
      const snapshot = detail?.snapshot ?? getNimiShell()?.snapshot;
      setLifecycle((prev) => reduceNimiSnapshot(prev, snapshot));
    };

    const onScopeChange = (event: Event) => {
      const detail = (event as CustomEvent<NimiScopeChangeEventDetail | undefined>).detail;
      const snapshot = getNimiShell()?.snapshot;
      setLifecycle((prev) => reduceNimiScopeChange(prev, snapshot, detail));
    };

    const onRevoked = () => {
      setLifecycle((prev) => reduceNimiRevoked(prev, getNimiShell()?.snapshot));
    };

    const attachShell = (shell: NimiShellElement | null) => {
      if (!shell || attachedShells.has(shell)) return;
      attachedShells.add(shell);
      shell.addEventListener('nimi:revoked', onRevoked, { signal });
    };

    document.addEventListener('nimi:ready', onSnapshotEvent, { signal });
    document.addEventListener('nimi:state-change', onSnapshotEvent, { signal });
    document.addEventListener('nimi:scope-change', onScopeChange, { signal });
    document.addEventListener('nimi:revoked', onRevoked, { signal });
    window.addEventListener('nimi:revoked', onRevoked, { signal });
    attachShell(getNimiShell());

    void waitForNimiShell({ signal }).then((shell) => {
      if (signal.aborted) return;
      attachShell(shell);
      setLifecycle((prev) => reduceNimiSnapshot(prev, shell.snapshot));
    }, () => {});
    return () => controller.abort();
  }, []);

  const language = typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
  const activeWorkspaceKey = lifecycle.connected && !lifecycle.revocationLocked
    ? (lifecycle.viewKey ?? 'connected')
    : null;
  return (
    <div className="flex h-full min-h-0 flex-col">
      {activeWorkspaceKey
        ? <ProjectWorkspace key={activeWorkspaceKey} language={language}>{children}</ProjectWorkspace>
        : <p role="status" className="p-4 text-sm opacity-75">{language === 'zh' ? '正在连接工作区…' : 'Connecting to your workspace…'}</p>}
    </div>
  );
}
