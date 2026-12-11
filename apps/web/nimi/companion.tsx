import { useEffect, useRef, useState } from 'react';
import { getNimiShell, waitForNimiShell } from '@nimiplatform/app-shell';
import {
  createPersonalProject,
  fetchProjectFileBlob,
  getDesignRunStatus,
  listPersonalProjects,
  listProjectFiles,
  listProjectMessages,
  stopDesignRun,
  submitDesignRun,
  type WorkspaceFile,
  type WorkspaceMessage,
  type WorkspaceProject,
} from './workspace-client';

function currentView() {
  const snapshot = getNimiShell()?.snapshot;
  return snapshot?.identity.status === 'signed-in' && !snapshot.pendingRevocation
    ? snapshot.webView?.viewKey ?? null
    : null;
}

export function OpenDesignCompanion() {
  const [view, setView] = useState(currentView);
  const [connected, setConnected] = useState(() => getNimiShell()?.snapshot.runtime.status === 'connected');

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const sync = () => {
      setView(currentView());
      setConnected(getNimiShell()?.snapshot.runtime.status === 'connected');
    };
    const revoke = () => setView(null);
    for (const event of ['nimi:ready', 'nimi:state-change', 'nimi:scope-change']) {
      document.addEventListener(event, sync, { signal });
    }
    window.addEventListener('nimi:revoked', revoke, { signal });
    void waitForNimiShell({ signal }).then((shell) => {
      if (signal.aborted) return;
      shell.addEventListener('nimi:revoked', revoke, { signal });
      sync();
    }, () => {});
    return () => controller.abort();
  }, []);

  // A reconnect keeps the unsent brief. An account change releases the entire
  // workspace, including pending requests and private file previews.
  return view ? <ProjectWorkspace key={view} connected={connected} /> : null;
}

function ProjectWorkspace({ connected }: { connected: boolean }) {
  const zh = navigator.language.toLowerCase().startsWith('zh');
  const label = (en: string, cn: string) => (zh ? cn : en);
  const [projects, setProjects] = useState<WorkspaceProject[]>([]);
  const [project, setProject] = useState('');
  const [files, setFiles] = useState<WorkspaceFile[]>([]);
  const [messages, setMessages] = useState<WorkspaceMessage[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draft = drafts[project] ?? '';
  const [name, setName] = useState('');
  const [run, setRun] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [preview, setPreview] = useState<{ url: string; file: WorkspaceFile } | null>(null);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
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
    setMessages([]);
    setPreview(null);
    setRun('');
  }, [project]);

  useEffect(() => {
    if (!project || !connected) return;
    const controller = new AbortController();
    void Promise.all([
      listProjectFiles(project, controller.signal),
      listProjectMessages(project, controller.signal),
    ]).then(([list, chat]) => {
      if (controller.signal.aborted) return;
      setFiles(list);
      setMessages(chat);
    }).catch((e) => {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    });
    return () => controller.abort();
  }, [connected, project, reload]);

  useEffect(() => {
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
      if (!controller.signal.aborted) {
        setRun('');
        setError(e instanceof Error ? e.message : String(e));
      }
    });
    return () => controller.abort();
  }, [connected, project, run]);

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
          {/AI_CONFIG|MODEL_UNCONFIGURED/i.test(error) && (
            <button type="button" onClick={() => getNimiShell()?.openModelDrawer('main')}>
              {label('Choose a design model', '选择设计模型')}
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
            setName('');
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
              {!messages.length && <p className="od-empty">{label('Send a brief to start designing.', '发送一段简报，开始设计。')}</p>}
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
                  setDrafts((current) => ({ ...current, [project]: next }));
                }}
              />
            </label>
            <button
              type="button"
              className="od-send"
              disabled={!connected || busy || !!run || !draft.trim()}
              onClick={() => void act(async (signal) => {
                const promptText = draft.trim();
                const r = await submitDesignRun(project, promptText, signal);
                signal.throwIfAborted();
                setRun(r.id);
                setDrafts((current) => current[project]?.trim() === promptText
                  ? { ...current, [project]: '' } : current);
              })}
            >
              {label('Send to project', '发送到项目')}
            </button>
            {run && <span role="status" className="od-progress">{label('Generating…', '正在生成…')}</span>}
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
            {preview && (
              <>
                <p>
                  {preview.file.name} ·{' '}
                  <a href={preview.url} download={preview.file.name}>{label('Download', '下载')}</a>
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
            )}
          </div>
        </section>
      )}
    </main>
  );
}
