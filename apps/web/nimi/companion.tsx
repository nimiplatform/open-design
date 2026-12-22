import { useEffect, useRef, useState } from 'react';
import {
  getNimiShell,
  waitForNimiShell,
  type NimiAppSessionSnapshot,
  type NimiShellElement,
} from '@nimiplatform/app-shell';
import {
  createInitialNimiViewLifecycleState,
  reduceNimiRevoked,
  reduceNimiScopeChange,
  reduceNimiSnapshot,
  type NimiScopeChangeEventDetail,
} from './shell-lifecycle';
import {
  createPersonalProject,
  fetchProjectFileBlob,
  getDesignRunStatus,
  listPersonalProjects,
  listProjectFiles,
  loadProjectThread,
  stopDesignRun,
  submitDesignRun,
  WorkspaceRequestError,
  type WorkspaceFile,
  type WorkspaceThread,
  type WorkspaceProject,
} from './workspace-client';

export function OpenDesignCompanion() {
  const [lifecycle, setLifecycle] = useState(() =>
    createInitialNimiViewLifecycleState(getNimiShell()?.snapshot),
  );

  useEffect(() => {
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

  // A reconnect keeps the unsent brief. An account change or revocation releases
  // the entire workspace, including pending requests and private file previews.
  return lifecycle.viewKey && !lifecycle.revocationLocked
    ? <ProjectWorkspace key={lifecycle.viewKey} connected={lifecycle.connected} />
    : null;
}

const modelConfigurationError = /AI_CONFIG|MODEL_UNCONFIGURED/i;

type BriefRequest = { id: string; conversationId: string | null };

function ProjectWorkspace({ connected }: { connected: boolean }) {
  const zh = navigator.language.toLowerCase().startsWith('zh');
  const label = (en: string, cn: string) => (zh ? cn : en);
  const [projects, setProjects] = useState<WorkspaceProject[]>([]);
  const [project, setProject] = useState('');
  const [files, setFiles] = useState<WorkspaceFile[]>([]);
  const [thread, setThread] = useState<WorkspaceThread | null>(null);
  const messages = thread?.messages ?? [];
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const unconfirmed = useRef(new Map<string, BriefRequest>());
  const draft = drafts[project] ?? '';
  const [name, setName] = useState('');
  const [run, setRun] = useState('');
  const [statusUnknown, setStatusUnknown] = useState(false);
  const [error, setError] = useState('');
  const needsModels = modelConfigurationError.test(error);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [preview, setPreview] = useState<{ url: string; file: WorkspaceFile } | null>(null);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), [project]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const attached = new WeakSet<EventTarget>();
    const clearModelIssue = () => setError(current => modelConfigurationError.test(current) ? '' : current);
    const attach = (shell: NimiShellElement | null) => {
      if (!shell || attached.has(shell)) return;
      attached.add(shell);
      shell.addEventListener('nimi:slot-change', clearModelIssue, { signal });
    };
    attach(getNimiShell());
    void waitForNimiShell({ signal }).then(attach, () => {});
    return () => controller.abort();
  }, []);
  useEffect(() => () => {
    if (preview) URL.revokeObjectURL(preview.url);
  }, [preview]);

  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    void listPersonalProjects(controller.signal).then((rows) => {
      if (controller.signal.aborted) return;
      setProjects(rows);
      setProject((current) => (rows.some((p) => p.id === current) ? current : rows[0]?.id || ''));
    }).catch((e) => {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    });
    return () => controller.abort();
  }, [connected, reload]);

  useEffect(() => {
    setFiles([]);
    setPreview(null);
    setRun('');
  }, [project]);

  useEffect(() => {
    setThread(null);
    if (!project || !connected) return;
    const controller = new AbortController();
    void Promise.all([
      listProjectFiles(project, controller.signal),
      loadProjectThread(project, controller.signal, unconfirmed.current.get(project)?.conversationId),
    ]).then(([list, chat]) => {
      if (controller.signal.aborted) return;
      setFiles(list);
      setThread(chat);
    }).catch((e) => {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    });
    return () => controller.abort();
  }, [connected, project, reload]);

  useEffect(() => {
    setStatusUnknown(false);
    if (!run || !connected || !project) return;
    const controller = new AbortController();
    void (async () => {
      while (!controller.signal.aborted) {
        const result = await getDesignRunStatus(run, controller.signal);
        if (controller.signal.aborted) return;
        if (['succeeded', 'failed', 'canceled'].includes(result.status)) {
          if (result.status === 'failed') {
            setError(label('Design run failed. See the conversation on your PC.', '设计任务失败，请查看主 PC 上的对话。'));
          }
          setRun('');
          setReload((n) => n + 1);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
    })().catch((e) => {
      if (controller.signal.aborted) return;
      if (e instanceof WorkspaceRequestError && (e.status === 403 || e.status === 404)) {
        setRun('');
        setError(label('This run is no longer available. Check the project on your PC.', '无法再查看此任务，请在电脑上检查项目。'));
      } else {
        setStatusUnknown(true);
      }
    });
    return () => controller.abort();
  }, [connected, project, run, reload]);

  async function act(fn: (signal: AbortSignal) => Promise<void>) {
    if (!connected || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError('');
    try {
      await fn(controller.signal);
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }

  async function open(file: WorkspaceFile, signal: AbortSignal) {
    const blob = await fetchProjectFileBlob(project, file, signal);
    signal.throwIfAborted();
    setPreview({ file, url: URL.createObjectURL(blob) });
  }

  return (
    <main className="od-companion">
      <header className="od-companion-head">
        <div className="od-brand">
          <img src="/app-icon.png" alt="" width="36" height="36" />
          <h1>OpenDesign</h1>
        </div>
      </header>
      {!connected && (
        <p role="status">
          {label('You can keep writing. Reconnect to your PC to send the brief.', '可继续编辑简报。重新连接主电脑后即可发送。')}
        </p>
      )}
      {error && (
        <p role="alert">
          {error}{' '}
          {needsModels && (
            <button type="button" onClick={() => getNimiShell()?.openCenter({ section: 'models' })}>
              {label('Open model settings', '打开模型设置')}
            </button>
          )}
        </p>
      )}
      <div className="od-companion-toolbar">
        <label>
          {label('Project', '项目')}
          <select
            value={project}
            disabled={!connected || busy || !!run}
            onChange={(e) => {
              setProject(e.target.value);
              setError('');
            }}
          >
            {projects.length === 0 && <option value="">{label('No projects yet', '暂无项目')}</option>}
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <button type="button" disabled={!connected || busy} onClick={() => setReload((n) => n + 1)}>
          {label('Refresh', '刷新')}
        </button>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          aria-label={label('New project name', '新项目名称')}
          placeholder={label('New project name', '新项目名称')}
        />
        <button
          type="button"
          disabled={!connected || !name.trim() || busy || !!run}
          onClick={() => void act(async (signal) => {
            const p = await createPersonalProject(name.trim(), signal);
            signal.throwIfAborted();
            setProjects((prev) => [p, ...prev]);
            setProject(p.id);
            setName((current) => current === name ? '' : current);
            setReload((n) => n + 1);
          })}
        >
          {label('Create project', '创建项目')}
        </button>
      </div>
      {project && (
        <section className="od-companion-columns">
          <div>
            <h2>{label('Design conversation', '设计对话')}</h2>
            <div className="od-thread">
              {thread && !messages.length && <p className="od-empty">{label('Send a brief to start designing.', '发送一段简报，开始设计。')}</p>}
              {messages.map((m, i) => (
                <p className="od-message" key={i}>
                  <strong>{m.role === 'user' ? label('You', '你') : 'OpenDesign'}</strong>
                  <br />
                  {m.content.replace(/^<od-title>[^<]*<\/od-title>\s*/u, '')}
                </p>
              ))}
            </div>
            <label className="od-brief-label">
              {label('Design brief', '设计简报')}
              <textarea
                placeholder={label('Describe what to create or change…', '描述想创作的内容或需要修改的地方…')}
                aria-label={label('Design brief', '设计简报')}
                value={draft}
                onChange={(e) => {
                  const next = e.target.value;
                  unconfirmed.current.delete(project);
                  setDrafts((current) => ({ ...current, [project]: next }));
                }}
              />
            </label>
            <button
              type="button"
              className="od-send"
              disabled={!connected || !thread || busy || !!run || !draft.trim()}
              onClick={() => void act(async (signal) => {
                if (!thread) return;
                const promptText = draft.trim();
                // If the PC accepted the brief but its reply was lost, reusing
                // this ID lets the daemon return the original design run.
                const request = unconfirmed.current.get(project) ?? { id: crypto.randomUUID(), conversationId: thread.conversationId };
                unconfirmed.current.set(project, request);
                try {
                  const r = await submitDesignRun(project, request.conversationId, promptText, request.id, signal);
                  signal.throwIfAborted();
                  setRun(r.id);
                  if (unconfirmed.current.get(project) === request) {
                    unconfirmed.current.delete(project);
                    setDrafts(current => ({ ...current, [project]: '' }));
                  }
                } catch (error) {
                  if (error instanceof WorkspaceRequestError && error.status < 500) throw error;
                  throw new Error(label(
                    'The PC did not confirm this brief. Send it again unchanged to check the original request.',
                    '电脑尚未确认收到简报。原样再次发送可核对上次请求。',
                  ));
                }
              })}
            >
              {label('Send to project', '发送到项目')}
            </button>
            {run && connected && (statusUnknown
              ? <p role="alert">{label('Generation may still be running. Refresh to check progress.', '任务可能仍在进行。点击刷新查看进度。')}</p>
              : <span role="status" className="od-progress">{label('Generating…', '正在生成…')}</span>)}
            {run && (
              <button
                type="button"
                disabled={!connected || busy}
                onClick={() => void act(async (signal) => { await stopDesignRun(run, signal); })}
              >
                {label('Stop generation', '停止生成')}
              </button>
            )}
          </div>
          <div>
            <h2>{label('Project files', '项目文件')}</h2>
            {!files.length && <p className="od-empty">{label('Files created in this project will appear here.', '项目生成的文件会出现在这里。')}</p>}
            {files.map((f) => (
              <button type="button" key={f.name} disabled={busy || !connected} onClick={() => void act((signal) => open(f, signal))}>
                {f.name}
              </button>
            ))}
            {preview && (() => {
              const latestFile = files.find((f) => f.name === preview.file.name) ?? null;
              const hasNewerVersion = Boolean(latestFile && latestFile.version !== preview.file.version);
              return (
                <>
                  <p data-preview-version={preview.file.version}>
                    {preview.file.name} ·{' '}
                    <a href={preview.url} download={preview.file.name}>{label('Download', '下载')}</a>
                    {hasNewerVersion && latestFile && (
                      <>
                        {' · '}
                        <span role="status">
                          {label('Newer version on PC', '主电脑有更新版本')}
                        </span>{' '}
                        <button
                          type="button"
                          disabled={busy || !connected}
                          onClick={() => void act((signal) => open(latestFile, signal))}
                        >
                          {label('Reload preview', '重新加载预览')}
                        </button>
                      </>
                    )}
                  </p>
                  {preview.file.mime === 'text/html' || preview.file.name.endsWith('.html')
                    ? <iframe sandbox="" src={preview.url} title={preview.file.name} />
                    : preview.file.mime.startsWith('image/')
                      ? <img src={preview.url} alt={preview.file.name} />
                      : preview.file.mime.startsWith('audio/')
                        ? <audio controls src={preview.url} />
                        : preview.file.mime.startsWith('video/')
                          ? <video controls src={preview.url} />
                          : null}
                </>
              );
            })()}
          </div>
        </section>
      )}
    </main>
  );
}
