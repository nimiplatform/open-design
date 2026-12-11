// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OpenDesignCompanion } from '../../nimi/companion';

const shell = Object.assign(new EventTarget(), {
  snapshot: {
    identity: { status: 'signed-in' }, runtime: { status: 'connected' },
    webView: { viewKey: 'first' }, pendingRevocation: false,
  },
});
vi.mock('@nimiplatform/app-shell', () => ({
  getNimiShell: () => shell,
  waitForNimiShell: async () => shell,
}));

let reading: AbortSignal | undefined;
beforeEach(() => {
  reading = undefined;
  shell.snapshot.webView.viewKey = 'first';
  shell.snapshot.runtime.status = 'connected';
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
    if (url === '/api/projects') return Response.json({ projects: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] });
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
  shell.snapshot.webView.viewKey = 'second';
  act(() => { document.dispatchEvent(new Event('nimi:scope-change')); });
  expect(reading!.aborted).toBe(true);
  expect((await screen.findByLabelText('Design brief') as HTMLTextAreaElement).value).toBe('');
  act(() => { shell.dispatchEvent(new Event('nimi:revoked')); });
  expect(screen.queryByLabelText('Design brief')).toBeNull();
});
