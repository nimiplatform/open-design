import { useEffect, useState } from 'react';
import { useNimiAppSession } from '@nimiplatform/kit/auth/app';
import { DESIGN_OPERATIONS as op } from '@open-design/contracts';
import { findWorkspaces, invokeDesign } from './workspace-client';
import { OpenDesignModelConfig } from './model-config';

type Project = { id: string; name: string };
type File = { name: string; size: number; version: string; mime: string };
type Message = { role: string; content: string };
export function OpenDesignCompanion() {
  const { snapshot } = useNimiAppSession();
  const scope = snapshot.runtime.status === 'connected' ? snapshot.runtime.scope : null;
  const zh = navigator.language.toLowerCase().startsWith('zh');
  const label = (en: string, cn: string) => zh ? cn : en;
  const [targets,setTargets] = useState<Awaited<ReturnType<typeof findWorkspaces>>>([]);
  const [target,setTarget] = useState(''), [projects,setProjects] = useState<Project[]>([]), [project,setProject] = useState('');
  const [files,setFiles] = useState<File[]>([]), [messages,setMessages] = useState<Message[]>([]);
  const [draft,setDraft] = useState(''), [name,setName] = useState(''), [run,setRun] = useState('');
  const [error,setError] = useState(''), [busy,setBusy] = useState(false), [reload,setReload] = useState(0);
  const [preview,setPreview] = useState<{ url: string; file: File } | null>(null);
  const [models,setModels] = useState(false);
  useEffect(() => {
    if (!scope) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([scope.signal, controller.signal]);
    void findWorkspaces(scope).then(rows => {
      if (signal.aborted) return;
      setTargets(rows); setTarget(current => rows.some(r => r.targetRef === current) ? current : rows.length === 1 ? rows[0]!.targetRef : '');
    }).catch(e => { if (!signal.aborted) setError(String(e)); });
    return () => controller.abort();
  }, [scope,reload]);
  useEffect(() => {
    if (!scope || !target) return;
    const controller = new AbortController(), signal = AbortSignal.any([scope.signal, controller.signal]);
    void invokeDesign<{ projects: Project[] }>(scope,target,op.projects,{},signal).then(result => {
      setProjects(result.projects); setProject(current => result.projects.some(p => p.id === current) ? current : result.projects[0]?.id || '');
    }).catch(e => { if (!signal.aborted) setError(String(e)); });
    return () => controller.abort();
  }, [scope,target,reload]);
  useEffect(() => {
    if (!scope || !target || !project) return;
    const controller = new AbortController(), signal = AbortSignal.any([scope.signal, controller.signal]);
    void Promise.all([
      invokeDesign<{files: File[]}>(scope,target,op.files,{project},signal),
      invokeDesign<{messages: Message[]}>(scope,target,op.messages,{project},signal),
    ]).then(([list,chat]) => { setFiles(list.files); setMessages(chat.messages); }).catch(e => { if (!signal.aborted) setError(String(e)); });
    return () => controller.abort();
  }, [scope,target,project,reload]);
  useEffect(() => {
    if (!run || !scope || !target) return;
    const controller = new AbortController(), signal = AbortSignal.any([scope.signal, controller.signal]);
    void (async () => {
      while (!signal.aborted) {
        const result = await invokeDesign<{status: string}>(scope,target,op.status,{project,run},signal);
        if (['succeeded','failed','canceled'].includes(result.status)) {
          if (result.status === 'failed') setError(label('Design run failed. See the conversation on your PC.', '设计任务失败，请查看主 PC 上的对话。'));
          setRun(''); setReload(n => n + 1); return;
        }
        await new Promise(resolve => setTimeout(resolve, 1200));
      }
    })().catch(e => { if (!signal.aborted) setError(String(e)); });
    return () => controller.abort();
  }, [scope,target,project,run]);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview.url); }, [preview]);
  async function act(fn: () => Promise<void>) {
    if (!scope || !target || busy) return;
    setBusy(true); setError('');
    try { await fn(); } catch (e) { if (!scope.signal.aborted) setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }
  async function open(file: File) {
    if (!scope) return;
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let offset = 0;
    do {
      const part = await invokeDesign<{base64: string; done: boolean}>(scope,target,op.read,{project,file:file.name,version:file.version,offset},scope.signal);
      const bytes = Uint8Array.from(atob(part.base64), c => c.charCodeAt(0)); chunks.push(bytes); offset += bytes.length;
      if (part.done && offset === file.size) break;
      if (!bytes.length || offset >= file.size) throw new Error('Incomplete project file');
    } while (offset < file.size);
    setPreview({ file, url: URL.createObjectURL(new Blob(chunks,{type:file.mime || 'application/octet-stream'})) });
  }
  return <main className="od-companion">
    <header><h1>OpenDesign</h1><button onClick={() => setModels(!models)}>{label('Models','模型设置')}</button></header>
    {models && <OpenDesignModelConfig />}
    {!scope && <p role="status">{label('Disconnected. Reconnect to continue with your draft.','连接已断开。重连后可以继续编辑草稿。')}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="od-companion-toolbar"><label>{label('PC workspace','PC 工作区')}<select value={target} disabled={!scope || busy || !!run} onChange={e=>{setTarget(e.target.value);setProject('');setFiles([]);setMessages([]);setPreview(null);}}>
      <option value="">{label('Select a workspace','选择工作区')}</option>{targets.map(t=><option key={t.targetRef} value={t.targetRef}>{t.displayName}</option>)}</select></label>
      <button disabled={!scope} onClick={()=>setReload(n=>n+1)}>{label('Refresh','刷新')}</button></div>
    {!target && <p>{label('Open OpenDesign on your primary PC and allow its workspace connection in Nimi Home.','请先在主 PC 打开 OpenDesign，并在 Nimi Home 中允许工作区连接。')}</p>}
    {target && <><div className="od-companion-toolbar"><label>{label('Project','项目')}<select value={project} disabled={busy || !!run} onChange={e=>{setProject(e.target.value);setFiles([]);setMessages([]);setPreview(null);}}>
      {projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      <input value={name} onChange={e=>setName(e.target.value)} aria-label={label('New project name','新项目名称')} placeholder={label('New project name','新项目名称')}/>
      <button disabled={!scope || !name.trim() || busy || !!run} onClick={()=>void act(async()=>{const p=await invokeDesign<Project>(scope!,target,op.create,{name:name.trim()},scope!.signal);setProjects(prev=>[p,...prev]);setProject(p.id);setName('');setPreview(null);setReload(n=>n+1);})}>{label('Create project','创建项目')}</button></div>
    {project && <section className="od-companion-columns"><div><h2>{label('Design conversation','设计对话')}</h2>
      {messages.map((m,i)=><p key={i}><strong>{m.role==='user'?label('You','你'):'Nimi'}</strong><br/>{m.content}</p>)}
      <textarea aria-label={label('Design brief','设计简报')} value={draft} onChange={e=>setDraft(e.target.value)} />
      <button disabled={!scope || busy || !!run || !draft.trim()} onClick={()=>void act(async()=>{const r=await invokeDesign<{id:string}>(scope!,target,op.submit,{project,prompt:draft.trim()},scope!.signal);setRun(r.id);setDraft('');})}>{label('Send to project','发送到项目')}</button>
      {run && <button disabled={!scope || busy} onClick={()=>void act(async()=>{await invokeDesign(scope!,target,op.stop,{project,run},scope!.signal);})}>{label('Stop generation','停止生成')}</button>}</div>
      <div><h2>{label('Project files','项目文件')}</h2>{files.map(f=><button key={f.name} disabled={busy || !scope} onClick={()=>void act(()=>open(f))}>{f.name}</button>)}
      {preview && <><p>{preview.file.name} · <a href={preview.url} download={preview.file.name}>{label('Download','下载')}</a></p>
      {preview.file.mime==='text/html' || preview.file.name.endsWith('.html') ? <iframe sandbox="" src={preview.url} title={preview.file.name}/> : preview.file.mime.startsWith('image/') ? <img src={preview.url} alt={preview.file.name}/> : preview.file.mime.startsWith('audio/') ? <audio controls src={preview.url}/> : preview.file.mime.startsWith('video/') ? <video controls src={preview.url}/> : null}</>}</div></section>}</>}
  </main>;
}
