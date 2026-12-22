// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OpenDesignCompanion } from '../../nimi/companion';

const shell = Object.assign(new EventTarget(), {
  openCenter: vi.fn(),
  snapshot: {
    webView: null,
    pendingRevocation: false,
    identity: { status: 'signed-in' as string },
    runtime: { status: 'connected' as string } as { status: string; reason?: 'manual-disconnect' | 'signed-out'; scope?: { viewKey: string } },
    view: { viewKey: 'first' } as { viewKey: string } | null,
    revoked: false,
    issue: null as { area: 'identity' | 'runtime'; message: string; reasonCode: string } | null,
  },
});
vi.mock('@nimiplatform/app-shell', () => ({
  getNimiShell: () => shell,
  waitForNimiShell: async () => shell,
}));

let reading: AbortSignal | undefined;
let projects: { id: string; name: string }[];
beforeEach(() => {
  reading = undefined;
  shell.openCenter.mockReset();
  projects = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
  shell.snapshot = {
    webView: null,
    pendingRevocation: false,
    identity: { status: 'signed-in' },
    runtime: { status: 'connected' },
    view: { viewKey: 'first' },
    revoked: false,
    issue: null,
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
    if (url === '/api/projects') return Response.json({ projects });
    if (url.endsWith('/files')) return Response.json({ files: [{ name: 'brief.html', mime: 'text/html', size: 5, mtime: 1 }] });
    if (url.endsWith('/conversations')) return Response.json({ conversations: [] });
    if (url.includes('/raw?')) {
      reading = options.signal!;
      return new Promise<Response>((_, reject) => reading!.addEventListener('abort', () => reject(reading!.reason)));
    }
    throw new Error(url);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('opens the model list for an unscoped configuration error without resending a brief', async () => {
  render(<OpenDesignCompanion />);
  const brief = await screen.findByLabelText('Design brief') as HTMLTextAreaElement;
  await screen.findByText('brief.html');
  fireEvent.change(brief, { target: { value: 'A personal project' } });
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: 'AI_CONFIG_INVALID' }, { status: 400 }));
  fireEvent.click(screen.getByText('Send to project'));
  fireEvent.click(await screen.findByText('Open model settings'));
  expect(shell.openCenter).toHaveBeenCalledWith({ section: 'models' });
  act(() => { shell.dispatchEvent(new CustomEvent('nimi:slot-change', { detail: { slotId: 'main' } })); });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(brief.value).toBe('A personal project');
  expect(vi.mocked(fetch).mock.calls.filter(([path]) => path === '/api/runs')).toHaveLength(1);
});

it('keeps a project error and the draft when a model changes', async () => {
  render(<OpenDesignCompanion />);
  await screen.findByText('brief.html');
  const brief = screen.getByLabelText('Design brief') as HTMLTextAreaElement;
  fireEvent.change(brief, { target: { value: 'A project draft' } });
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: 'PROJECT_UNAVAILABLE' }, { status: 400 }));
  fireEvent.click(screen.getByText('Send to project'));
  const error = await screen.findByRole('alert');
  act(() => { shell.dispatchEvent(new CustomEvent('nimi:slot-change', { detail: { slotId: 'main' } })); });
  expect(screen.getByRole('alert')).toBe(error);
  expect(brief.value).toBe('A project draft');
  expect(vi.mocked(fetch).mock.calls.filter(([path]) => path === '/api/runs')).toHaveLength(1);
});

it('keeps a brief on reconnect, separates project drafts and discards them on account switch', async () => {
  render(<OpenDesignCompanion />);
  const brief = await screen.findByLabelText('Design brief') as HTMLTextAreaElement;
  fireEvent.change(brief, { target: { value: 'Private sketch' } });
  const projects = screen.getByRole('combobox');
  fireEvent.change(projects, { target: { value: 'b' } });
  expect(brief.value).toBe('');
  fireEvent.change(projects, { target: { value: 'a' } });
  expect(brief.value).toBe('Private sketch');

  shell.snapshot.runtime.status = 'disconnected';
  act(() => { document.dispatchEvent(new Event('nimi:state-change')); });
  expect(brief.value).toBe('Private sketch');
  expect((screen.getByText('Send to project') as HTMLButtonElement).disabled).toBe(true);
  shell.snapshot.runtime.status = 'connected';
  act(() => { document.dispatchEvent(new Event('nimi:scope-change')); });
  expect(brief.value).toBe('Private sketch');
  fireEvent.click(await screen.findByText('brief.html'));
  await waitFor(() => expect(reading).toBeDefined());
  shell.snapshot.view = { viewKey: 'second' };
  act(() => { document.dispatchEvent(new Event('nimi:scope-change')); });
  expect(reading!.aborted).toBe(true);
  expect((await screen.findByLabelText('Design brief') as HTMLTextAreaElement).value).toBe('');
  act(() => { shell.dispatchEvent(new Event('nimi:revoked')); });
  expect(screen.queryByLabelText('Design brief')).toBeNull();
});

it('stops a pending file read if the selected project is no longer shared after reconnect', async () => {
  render(<OpenDesignCompanion />);
  fireEvent.click(await screen.findByText('brief.html'));
  await waitFor(() => expect(reading).toBeDefined());
  shell.snapshot.runtime.status = 'disconnected';
  act(() => { document.dispatchEvent(new Event('nimi:state-change')); });
  projects = [{ id: 'b', name: 'B' }];
  shell.snapshot.runtime.status = 'connected';
  act(() => { document.dispatchEvent(new Event('nimi:state-change')); });
  await waitFor(() => expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('b'));
  expect(reading!.aborted).toBe(true);
  await waitFor(() => expect((screen.getByRole('combobox') as HTMLSelectElement).disabled).toBe(false));
});

it('keeps the next project name typed while creation is in progress', async () => {
  render(<OpenDesignCompanion />);
  await screen.findByText('brief.html');
  const name = screen.getByLabelText('New project name') as HTMLInputElement;
  fireEvent.change(name, { target: { value: 'Poster' } });
  let finish!: (response: Response) => void;
  vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
  fireEvent.click(screen.getByText('Create project'));
  fireEvent.change(name, { target: { value: 'Slides' } });
  const project = { id: 'new', name: 'Poster' };
  projects.unshift(project);
  finish(Response.json({ project }));
  await waitFor(() => expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('new'));
  expect(name.value).toBe('Slides');
});

it('checks a running design again after a temporary outage without submitting a second brief', async () => {
  render(<OpenDesignCompanion />);
  await screen.findByText('brief.html');
  const brief = screen.getByLabelText('Design brief') as HTMLTextAreaElement;
  const submit = screen.getByText('Send to project') as HTMLButtonElement;
  const request = vi.mocked(fetch);
  const original = request.getMockImplementation()!;
  let checks = 0;
  request.mockImplementation(async (url, init) => {
    if (url === '/api/runs') return Response.json({ runId: 'first' });
    if (url === '/api/runs/first') {
      if (++checks === 1) return new Response(null, { status: 502 });
      return Response.json({ status: 'succeeded' });
    }
    return original(url, init);
  });
  fireEvent.change(brief, { target: { value: 'Poster' } });
  fireEvent.click(submit);
  await screen.findByRole('alert');
  fireEvent.change(brief, { target: { value: 'Make the title bigger' } });
  expect(submit.disabled).toBe(true);
  fireEvent.click(screen.getByText('Refresh'));
  await waitFor(() => expect(submit.disabled).toBe(false));
  expect(checks).toBe(2);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(brief.value).toBe('Make the title bigger');
  expect(request.mock.calls.filter(([url]) => url === '/api/runs')).toHaveLength(1);
});

it('lets the user continue after the PC confirms a run no longer exists', async () => {
  render(<OpenDesignCompanion />);
  await screen.findByText('brief.html');
  const brief = screen.getByLabelText('Design brief');
  const submit = screen.getByText('Send to project') as HTMLButtonElement;
  vi.mocked(fetch)
    .mockResolvedValueOnce(Response.json({ runId: 'removed' }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  fireEvent.change(brief, { target: { value: 'Poster' } });
  fireEvent.click(submit);
  expect((await screen.findByRole('alert')).textContent).toContain('no longer available');
  fireEvent.change(brief, { target: { value: 'Slides' } });
  expect(submit.disabled).toBe(false);
});

it('submits to the displayed conversation and waits for the current thread after refresh', async () => {
  const request = vi.mocked(fetch);
  const original = request.getMockImplementation()!;
  let finish!: (value: Response) => void;
  const thread = new Promise<Response>(resolve => { finish = resolve; });
  const briefs: unknown[] = [];
  let refresh = false;
  request.mockImplementation(async (url, init) => {
    if (url === '/api/projects/a/conversations') {
      return refresh ? thread : Response.json({ conversations: [{ id: 'recent' }, { id: 'oldest' }] });
    }
    if (url === '/api/projects/a/conversations/recent/messages') {
      return Response.json({ messages: [{ role: 'assistant', content: 'Recent design' }] });
    }
    if (url === '/api/runs') {
      briefs.push(JSON.parse(String(init?.body)));
      return Response.json({ runId: 'run' });
    }
    if (url === '/api/runs/run') return Response.json({ status: 'succeeded' });
    return original(url, init);
  });
  render(<OpenDesignCompanion />);
  await screen.findByText('Recent design');
  const brief = screen.getByLabelText('Design brief');
  const submit = screen.getByText('Send to project') as HTMLButtonElement;
  fireEvent.change(brief, { target: { value: 'Add a heading' } });
  refresh = true;
  fireEvent.click(screen.getByText('Refresh'));
  expect(submit.disabled).toBe(true);
  fireEvent.click(submit);
  expect(briefs).toEqual([]);
  refresh = false;
  finish(Response.json({ conversations: [{ id: 'recent' }, { id: 'oldest' }] }));
  await waitFor(() => expect(submit.disabled).toBe(false));
  fireEvent.click(submit);
  await waitFor(() => expect(briefs).toEqual([
    expect.objectContaining({ projectId: 'a', conversationId: 'recent', message: 'Add a heading' }),
  ]));
});

it('reuses the request ID for a lost response, but starts a new request after confirmation', async () => {
  const request = vi.mocked(fetch);
  const original = request.getMockImplementation()!;
  const submissions: Array<{ conversationId: string; clientRequestId: string }> = [];
  request.mockImplementation(async (url, init) => {
    if (url === '/api/projects/a/conversations') {
      const leaf = { id: 'leaf' };
      const photos = { id: 'photos' };
      return Response.json({ conversations: submissions.length ? [photos, leaf] : [leaf, photos] });
    }
    if (url === '/api/projects/a/conversations/leaf/messages' || url === '/api/projects/a/conversations/photos/messages') {
      return Response.json({ messages: [{ role: 'assistant', content: url.includes('/leaf/') ? 'Leaves' : 'Photos' }] });
    }
    if (url === '/api/runs') {
      submissions.push(JSON.parse(String(init?.body)));
      if (submissions.length === 1) throw new TypeError('Connection closed');
      return Response.json({ runId: 'first' });
    }
    if (url === '/api/runs/first') return Response.json({ status: 'succeeded' });
    return original(url, init);
  });
  render(<OpenDesignCompanion />);
  await screen.findByText('brief.html');
  const brief = screen.getByLabelText('Design brief') as HTMLTextAreaElement;
  const submit = screen.getByText('Send to project') as HTMLButtonElement;
  fireEvent.change(brief, { target: { value: 'Draw a leaf' } });
  fireEvent.click(submit);
  await screen.findByRole('alert');
  expect(submissions).toHaveLength(1);
  expect(brief.value).toBe('Draw a leaf');
  // The PC starts work on another conversation before the browser reconnects.
  fireEvent.click(screen.getByText('Refresh'));
  await waitFor(() => expect(submit.disabled).toBe(false));
  expect(screen.getByText('Leaves')).toBeTruthy();
  fireEvent.click(submit);
  await waitFor(() => expect(brief.value).toBe(''));
  expect(submissions[0]!.clientRequestId).toBeTruthy();
  expect(submissions[1]).toEqual(submissions[0]);
  fireEvent.change(brief, { target: { value: 'Draw a leaf' } });
  await waitFor(() => expect(submit.disabled).toBe(false));
  fireEvent.click(submit);
  await waitFor(() => expect(submissions).toHaveLength(3));
  expect(submissions[2]!.clientRequestId).not.toBe(submissions[0]!.clientRequestId);
});

it('keeps revocation latched across same-tick state-change and unlocks on state-change-only explicit sign-out', async () => {
  render(<OpenDesignCompanion />);
  const brief = await screen.findByLabelText('Design brief') as HTMLTextAreaElement;
  fireEvent.change(brief, { target: { value: 'Secret brief' } });

  // Pause/revocation with signed-in identity still carrying view must unmount & stay unmounted.
  shell.snapshot = {
    webView: null,
    pendingRevocation: false,
    identity: { status: 'signed-in' },
    runtime: { status: 'disconnected' },
    view: { viewKey: 'first' },
    revoked: true,
    issue: { area: 'runtime', message: 'Paused', reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED' },
  };
  act(() => {
    shell.dispatchEvent(new CustomEvent('nimi:revoked', { detail: { reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED' } }));
    document.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: null, viewKey: null, retained: false, reason: 'revoked' },
    }));
    document.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot: shell.snapshot } }));
  });
  expect(screen.queryByLabelText('Design brief')).toBeNull();

  // Follow-up state-change without issue while still signed-in & disconnected stays locked.
  shell.snapshot = {
    webView: null,
    pendingRevocation: false,
    identity: { status: 'signed-in' },
    runtime: { status: 'disconnected' },
    view: { viewKey: 'first' },
    revoked: false,
    issue: null,
  };
  act(() => {
    document.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot: shell.snapshot } }));
  });
  expect(screen.queryByLabelText('Design brief')).toBeNull();

  // Explicit state-change-only signed-out clears revocation latch; a fresh sign-in mounts clean with empty brief.
  shell.snapshot = {
    webView: null,
    pendingRevocation: false,
    identity: { status: 'signed-out' },
    runtime: { status: 'disconnected', reason: 'signed-out' },
    view: null,
    revoked: false,
    issue: null,
  };
  act(() => {
    document.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot: shell.snapshot } }));
  });
  expect(screen.queryByLabelText('Design brief')).toBeNull();

  shell.snapshot = {
    webView: null,
    pendingRevocation: false,
    identity: { status: 'signed-in' },
    runtime: { status: 'connected', scope: { viewKey: 'connection-2' } },
    view: { viewKey: 'web-2-1' },
    revoked: false,
    issue: null,
  };
  act(() => {
    document.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot: shell.snapshot } }));
  });
  expect((await screen.findByLabelText('Design brief') as HTMLTextAreaElement).value).toBe('');
});

it('keeps preview and download bound to the exact same version and offers explicit reload when PC updates the file', async () => {
  let fileVersion = { name: 'brief.html', mime: 'text/html', size: 10, mtime: 100 };
  let rawBody = '<html><body>v1</body></html>';
  const blobs = new Map<string, string>();
  let nextBlobId = 0;
  const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    const url = `blob:od-${++nextBlobId}`;
    blobs.set(url, String((blob as Blob).size));
    return url;
  });
  const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const request = vi.mocked(fetch);
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (url, init) => {
    if (String(url).endsWith('/files')) return Response.json({ files: [fileVersion] });
    if (String(url).includes('/raw?')) return new Response(rawBody, { status: 200, headers: { 'content-type': 'text/html' } });
    return original(url, init);
  });

  try {
    render(<OpenDesignCompanion />);
    fireEvent.click(await screen.findByText('brief.html'));
    const iframe = await screen.findByTitle('brief.html') as HTMLIFrameElement;
    const download = screen.getByRole('link', { name: 'Download' }) as HTMLAnchorElement;
    expect(iframe.getAttribute('src')).toBe('blob:od-1');
    expect(download.getAttribute('href')).toBe('blob:od-1');
    expect(screen.queryByText('Newer version on PC')).toBeNull();

    // PC saves v2; Refresh updates file list but keeps existing preview & download matched to v1 until user reloads.
    fileVersion = { name: 'brief.html', mime: 'text/html', size: 22, mtime: 200 };
    rawBody = '<html><body>v2 updated</body></html>';
    fireEvent.click(screen.getByText('Refresh'));
    await screen.findByText('Newer version on PC');
    expect(iframe.getAttribute('src')).toBe('blob:od-1');
    expect(download.getAttribute('href')).toBe('blob:od-1');

    fireEvent.click(screen.getByText('Reload preview'));
    await waitFor(() => expect(iframe.getAttribute('src')).toBe('blob:od-2'));
    expect(download.getAttribute('href')).toBe('blob:od-2');
    expect(screen.queryByText('Newer version on PC')).toBeNull();
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:od-1'));
  } finally {
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
  }
});
