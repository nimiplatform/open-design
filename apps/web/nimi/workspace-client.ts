export type WorkspaceProject = { id: string; name: string };
export type WorkspaceFile = { name: string; size: number; version: string; mime: string };
export type WorkspaceMessage = { role: string; content: string };

async function requestJson<T>(url: string, init: RequestInit & { signal?: AbortSignal } = {}): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  if (!response.ok) {
    let detail = `Request failed (${response.status})`;
    try {
      const data = (await response.json()) as { error?: string; message?: string };
      if (data?.error) detail = data.error;
      else if (data?.message) detail = data.message;
    } catch {
      // keep status fallback
    }
    throw new Error(detail);
  }
  return (await response.json()) as T;
}

export async function listPersonalProjects(signal?: AbortSignal): Promise<WorkspaceProject[]> {
  const { projects } = await requestJson<{
    projects: Array<{ id: string; name: string; workspaceId?: string; metadata?: { baseDir?: string } }>;
  }>('/api/projects', { signal });
  return projects
    .filter((p) => !p.workspaceId && !p.metadata?.baseDir)
    .map(({ id, name }) => ({ id, name }));
}

export async function createPersonalProject(name: string, signal?: AbortSignal): Promise<WorkspaceProject> {
  const result = await requestJson<{ project: WorkspaceProject }>('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ id: crypto.randomUUID(), name, metadata: { kind: 'prototype' } }),
    signal,
  });
  return { id: result.project.id, name: result.project.name };
}

export async function listProjectFiles(projectId: string, signal?: AbortSignal): Promise<WorkspaceFile[]> {
  const listing = await requestJson<{
    files: Array<{ name: string; size: number; mtime: number; mime: string }>;
  }>(`/api/projects/${encodeURIComponent(projectId)}/files`, { signal });
  return listing.files.map((f) => ({
    name: f.name,
    size: f.size,
    version: `${f.mtime}-${f.size}`,
    mime: f.mime,
  }));
}

export async function listProjectMessages(projectId: string, signal?: AbortSignal): Promise<WorkspaceMessage[]> {
  const encoded = encodeURIComponent(projectId);
  const { conversations } = await requestJson<{ conversations: Array<{ id: string }> }>(
    `/api/projects/${encoded}/conversations`,
    { signal },
  );
  if (!conversations.length) return [];
  const { messages } = await requestJson<{ messages: Array<{ role: string; content: string }> }>(
    `/api/projects/${encoded}/conversations/${encodeURIComponent(conversations[0]!.id)}/messages`,
    { signal },
  );
  return messages.slice(-20).map((m) => ({
    role: m.role,
    content: String(m.content || '').slice(0, 4096),
  }));
}

export async function submitDesignRun(projectId: string, prompt: string, signal?: AbortSignal): Promise<{ id: string }> {
  const result = await requestJson<{ runId: string }>('/api/runs', {
    method: 'POST',
    body: JSON.stringify({
      projectId,
      agentId: 'nimi',
      sessionMode: 'design',
      message: prompt,
      currentPrompt: prompt,
      clientRequestId: crypto.randomUUID(),
    }),
    signal,
  });
  return { id: result.runId };
}

export async function getDesignRunStatus(runId: string, signal?: AbortSignal): Promise<{ status: string }> {
  const result = await requestJson<{ status: string }>(`/api/runs/${encodeURIComponent(runId)}`, { signal });
  return { status: result.status };
}

export async function stopDesignRun(runId: string, signal?: AbortSignal): Promise<void> {
  await requestJson(`/api/runs/${encodeURIComponent(runId)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ origin: 'user_stop' }),
    signal,
  });
}

export async function fetchProjectFileBlob(projectId: string, file: WorkspaceFile, signal?: AbortSignal): Promise<Blob> {
  const parts = file.name.split('/');
  if (parts.some((v) => !v || v === '.' || v === '..' || v.includes('\\'))) {
    throw new Error('Invalid project file path');
  }
  const params = new URLSearchParams({ path: parts.join('/') });
  const response = await fetch(
    `/api/projects/${encodeURIComponent(projectId)}/raw?${params.toString()}`,
    { signal },
  );
  if (!response.ok) {
    throw new Error(`Unable to read project file (${response.status})`);
  }
  const buffer = await response.arrayBuffer();
  return new Blob([buffer], { type: file.mime || 'application/octet-stream' });
}
