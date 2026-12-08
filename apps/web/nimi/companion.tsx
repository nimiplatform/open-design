import { useEffect, useRef, useState } from 'react';
import { getNimiShell, waitForNimiShell, type NimiShellElement } from '@nimiplatform/app-shell';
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
import { OpenDesignModelConfig } from './model-config';
import type {} from './nimi-app-shell';

function isShellAuthorized(shell: NimiShellElement | null): boolean {
  if (!shell) return false;
  const snapshot = shell.snapshot;
  return (
    snapshot.identity.status === 'signed-in'
    && !snapshot.pendingRevocation
    && snapshot.webView !== null
  );
}

function isShellConnected(shell: NimiShellElement | null): boolean {
  return isShellAuthorized(shell) && shell?.snapshot.runtime.status === 'connected';
}

export function OpenDesignCompanion() {
  const zh = navigator.language.toLowerCase().startsWith('zh');
  const label = (en: string, cn: string) => (zh ? cn : en);
  const [authorized, setAuthorized] = useState(() => isShellAuthorized(getNimiShell()));
  const [connected, setConnected] = useState(() => isShellConnected(getNimiShell()));
  const [projects, setProjects] = useState<WorkspaceProject[]>([]);
  const [project, setProject] = useState('');
  const [files, setFiles] = useState<WorkspaceFile[]>([]);
  const [messages, setMessages] = useState<WorkspaceMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [name, setName] = useState('');
  const [run, setRun] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [preview, setPreview] = useState<{ url: string; file: WorkspaceFile } | null>(null);
  const [models, setModels] = useState(false);
  const previewUrlRef = useRef<string | null>(null);

  useEffect(() => {
    previewUrlRef.current = preview?.url ?? null;
    return () => {
      if (preview) {
        URL.revokeObjectURL(preview.url);
        if (previewUrlRef.current === preview.url) {
          previewUrlRef.current = null;
        }
      }
    };
  }, [preview]);

  useEffect(() => {
    let disposed = false;
    let attachedShell: NimiShellElement | null = null;
    const controller = new AbortController();

    const clearPrivateState = () => {
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
        previewUrlRef.current = null;
      }
      setProjects([]);
      setProject('');
      setFiles([]);
      setMessages([]);
      setDraft('');
      setName('');
      setRun('');
      setPreview(null);
      setError('');
      setModels(false);
    };

    const sync = () => {
      if (disposed) return;
      const shell = getNimiShell();
      const nextAuthorized = isShellAuthorized(shell);
      setAuthorized(nextAuthorized);
      setConnected(isShellConnected(shell));
      if (!nextAuthorized) {
        clearPrivateState();
      }
    };

    const onRevoked = () => {
      if (disposed) return;
      setAuthorized(false);
      setConnected(false);
      clearPrivateState();
    };

    document.addEventListener('nimi:ready', sync);
    document.addEventListener('nimi:state-change', sync);
    document.addEventListener('nimi:scope-change', sync);
    document.addEventListener('nimi:revoked', onRevoked);
    window.addEventListener('nimi:revoked', onRevoked);
    void waitForNimiShell({ signal: controller.signal }).then((shell) => {
      if (disposed) return;
      attachedShell = shell;
      shell.addEventListener('nimi:revoked', onRevoked);
      sync();
    }, () => {});
    return () => {
      disposed = true;
      controller.abort();
      document.removeEventListener('nimi:ready', sync);
      document.removeEventListener('nimi:state-change', sync);
      document.removeEventListener('nimi:scope-change', sync);
      document.removeEventListener('nimi:revoked', onRevoked);
      window.removeEventListener('nimi:revoked', onRevoked);
      attachedShell?.removeEventListener('nimi:revoked', onRevoked);
    };
  }, []);

  useEffect(() => {
    if (!connected || !authorized) return;
    const controller = new AbortController();
    void listPersonalProjects(controller.signal).then((rows) => {
      if (controller.signal.aborted) return;
      setError('');
      setProjects(rows);
      setProject((current) => (rows.some((p) => p.id === current) ? current : rows[0]?.id || ''));
    }).catch((e) => {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    });
    return () => controller.abort();
  }, [authorized, connected, reload]);

  useEffect(() => {
    if (!project) {
      setFiles([]);
      setMessages([]);
      setPreview(null);
      return;
    }
    if (!connected || !authorized) return;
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
  }, [authorized, connected, project, reload]);

  useEffect(() => {
    if (!run || !connected || !authorized || !project) return;
    const controller = new AbortController();
    void (async () => {
      while (!controller.signal.aborted) {
        const result = await getDesignRunStatus(run, controller.signal);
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
  }, [authorized, connected, project, run]);

  async function act(fn: () => Promise<void>) {
    if (!connected || !authorized || busy) return;
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function open(file: WorkspaceFile) {
    if (!project || !isShellAuthorized(getNimiShell())) return;
    const blob = await fetchProjectFileBlob(project, file);
    if (!isShellAuthorized(getNimiShell())) return;
    setPreview({ file, url: URL.createObjectURL(blob) });
  }

  return (
    <main className="od-companion">
      <header className="od-companion-head">
        <div className="od-brand">
          <img src="/app-icon.png" alt="" width="36" height="36" />
          <h1>OpenDesign</h1>
        </div>
        <div className="od-account">
          {authorized && (
            <button type="button" className="od-models" aria-expanded={models} onClick={() => setModels(!models)}>
              {label('Model settings', '模型设置')}
            </button>
          )}
          <nimi-status-pill variant="pill" align="end" />
        </div>
      </header>
      {authorized && models && (
        <section className="od-model-panel" aria-label={label('Model settings', '模型设置')}>
          <OpenDesignModelConfig />
        </section>
      )}
      {!connected && (
        <p role="status">
          {label('Disconnected. Reconnect to your PC OpenDesign workspace to continue.', '连接已断开。重连主 PC 上的 OpenDesign 工作区后可继续编辑。')}
        </p>
      )}
      {error && (
        <p role="alert">
          {error}{' '}
          {/AI_CONFIG|MODEL_UNCONFIGURED/i.test(error) && (
            <button type="button" onClick={() => getNimiShell()?.openModelDrawer('main')}>
              {label('Open model settings', '打开模型设置')}
            </button>
          )}
        </p>
      )}
      {authorized && (
        <div className="od-companion-toolbar">
        <label>
          {label('Project', '项目')}
          <select
            value={project}
            disabled={!connected || busy || !!run}
            onChange={(e) => {
              setProject(e.target.value);
              setFiles([]);
              setMessages([]);
              setPreview(null);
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
          onClick={() => void act(async () => {
            const p = await createPersonalProject(name.trim());
            setProjects((prev) => [p, ...prev]);
            setProject(p.id);
            setName('');
            setPreview(null);
            setReload((n) => n + 1);
          })}
        >
          {label('Create project', '创建项目')}
        </button>
        </div>
      )}
      {authorized && project && (
        <section className="od-companion-columns">
          <div>
            <h2>{label('Design conversation', '设计对话')}</h2>
            <div className="od-thread">
              {!messages.length && <p className="od-empty">{label('Send a brief to start designing.', '发送一段简报，开始设计。')}</p>}
              {messages.map((m, i) => (
                <p className="od-message" key={i}>
                  <strong>{m.role === 'user' ? label('You', '你') : 'Nimi'}</strong>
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
                onChange={(e) => setDraft(e.target.value)}
              />
            </label>
            <button
              type="button"
              className="od-send"
              disabled={!connected || busy || !!run || !draft.trim()}
              onClick={() => void act(async () => {
                const promptText = draft.trim();
                const r = await submitDesignRun(project, promptText);
                setRun(r.id);
                setDraft((current) => (current.trim() === promptText ? '' : current));
              })}
            >
              {label('Send to project', '发送到项目')}
            </button>
            {run && <span role="status" className="od-progress">{label('Generating…', '正在生成…')}</span>}
            {run && (
              <button
                type="button"
                disabled={!connected || busy}
                onClick={() => void act(async () => { await stopDesignRun(run); })}
              >
                {label('Stop generation', '停止生成')}
              </button>
            )}
          </div>
          <div>
            <h2>{label('Project files', '项目文件')}</h2>
            {!files.length && <p className="od-empty">{label('Files created in this project will appear here.', '项目生成的文件会出现在这里。')}</p>}
            {files.map((f) => (
              <button type="button" key={f.name} disabled={busy || !connected} onClick={() => void act(() => open(f))}>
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
