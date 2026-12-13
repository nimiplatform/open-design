// @ts-nocheck
// Tests for `apps/daemon/src/finalize-design.ts` — fills in across phases
// D-I. Phase D adds the truncation helper tests; phases E-I extend.
//
// Per memory `project_open_design_493_merged.md`: this file uses
// `import fs from 'node:fs'` (default import) so `vi.spyOn(fs, '<fn>')`
// can redefine properties on the underlying CJS exports object. ESM
// namespace import (`import * as fs from 'node:fs'`) gives a frozen
// Module Namespace Object that `vi.spyOn` cannot mutate.

import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  closeDatabase,
  insertConversation,
  insertProject,
  openDatabase,
  upsertMessage,
} from '../src/db.js';
import * as nimiHost from '../src/nimi-host-client.js';
import { isSafeId, writeProjectFile } from '../src/projects.js';
import {
  appendVersionedApiPath,
  buildSynthesisPrompt,
  callAnthropicWithRetry,
  extractDesignMd,
  finalizeDesignPackage,
  FinalizePackageLockedError,
  FinalizeUpstreamError,
  resolveCurrentArtifact,
  truncateTranscriptForPrompt,
} from '../src/design/index.js';

void appendVersionedApiPath;

// Touch the imports so the unused-import linter stays quiet on the scaffold.
void finalizeDesignPackage;
void FinalizePackageLockedError;
void FinalizeUpstreamError;

const PROJECT_ID = 'project-1';
let tempDir: string | null = null;
let projectsRoot: string | null = null;

afterEach(() => {
  if (tempDir) closeDatabase();
  vi.restoreAllMocks();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = null;
  projectsRoot = null;
});

function setupResolverFixture(): { db: any; projectsRoot: string } {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-finalize-'));
  const db = openDatabase(tempDir);
  insertProject(db, {
    id: PROJECT_ID,
    name: 'Project',
    createdAt: 1,
    updatedAt: 1,
  });
  projectsRoot = path.join(tempDir, 'projects');
  fs.mkdirSync(path.join(projectsRoot, PROJECT_ID), { recursive: true });
  return { db, projectsRoot };
}

function setActiveTab(db: any, name: string) {
  db.prepare(
    `INSERT INTO tabs (project_id, name, position, is_active) VALUES (?, ?, ?, 1)`,
  ).run(PROJECT_ID, name, 0);
}

const HEADER = JSON.stringify({
  kind: 'header',
  schemaVersion: 2,
  projectId: 'proj-1',
  exportedAt: '2026-05-07T14:00:00.000Z',
  conversationCount: 1,
  messageCount: 100,
});

function buildSyntheticJsonl(messageCount: number, perMessageBytes: number): string {
  // Each message line is roughly `perMessageBytes` long after stringify.
  const lines = [HEADER, JSON.stringify({ kind: 'conversation', id: 'c1', title: 't', createdAt: 1, updatedAt: 1 })];
  const padBytes = Math.max(0, perMessageBytes - 80);
  const filler = 'x'.repeat(padBytes);
  for (let i = 0; i < messageCount; i += 1) {
    lines.push(JSON.stringify({
      kind: 'message',
      id: `m${i}`,
      role: 'user',
      position: i,
      blocks: [{ type: 'text', text: `msg-${i}-${filler}` }],
    }));
  }
  return lines.join('\n') + '\n';
}

describe('truncateTranscriptForPrompt', () => {
  it('returns the input verbatim when the JSONL fits under the 384 KiB cap', () => {
    // 50 messages at ~100 bytes each = ~5 KB total; well under the cap.
    const jsonl = buildSyntheticJsonl(50, 100);
    expect(Buffer.byteLength(jsonl, 'utf8')).toBeLessThan(384 * 1024);

    const out = truncateTranscriptForPrompt(jsonl);

    expect(out).toBe(jsonl);
    expect(out).not.toContain('"kind":"truncated"');
    // Every message line round-trips.
    for (let i = 0; i < 50; i += 1) {
      expect(out).toContain(`"id":"m${i}"`);
    }
  });

  it('head+tail truncates with a single marker line when the JSONL exceeds the 384 KiB cap', () => {
    // 800 messages at ~1 KB each = ~800 KB total; comfortably above the cap.
    const jsonl = buildSyntheticJsonl(800, 1024);
    expect(Buffer.byteLength(jsonl, 'utf8')).toBeGreaterThan(384 * 1024);

    const out = truncateTranscriptForPrompt(jsonl);

    // Output is bounded by the cap (allow a small tolerance for the
    // marker + reservation slack).
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(384 * 1024);

    // Header line survives.
    expect(out.split('\n')[0]).toBe(HEADER);

    // Exactly one truncation marker present, with a non-zero omittedBytes.
    const markerMatches = out.match(/\{"kind":"truncated","reason":"size","omittedBytes":\d+\}/g);
    expect(markerMatches).not.toBeNull();
    expect(markerMatches).toHaveLength(1);
    const omittedBytes = Number(markerMatches![0].match(/"omittedBytes":(\d+)/)![1]);
    expect(omittedBytes).toBeGreaterThan(0);

    // Both ends preserved: first message after header survives; last
    // message before the trailing newline survives.
    expect(out).toContain('"id":"m0"');
    expect(out).toContain('"id":"m799"');

    // Middle messages (e.g. m400) should NOT all survive — at least one
    // must be omitted; otherwise we wouldn't have needed the marker.
    const surviving = (out.match(/"id":"m\d+"/g) || []).map((s) => Number(s.match(/m(\d+)/)![1]));
    expect(surviving.length).toBeLessThan(800);
    expect(surviving).toContain(0);
    expect(surviving).toContain(799);
  });
});

describe('resolveCurrentArtifact', () => {
  it('returns the active-tab artifact when its sidecar is present, even if a newer artifact exists elsewhere', async () => {
    const { db, projectsRoot } = setupResolverFixture();

    // Older artifact - active tab points here.
    await writeProjectFile(projectsRoot, PROJECT_ID, 'pinned.html', '<p>pinned body</p>', {
      artifactManifest: {
        version: 1,
        kind: 'html',
        title: 'Pinned',
        entry: 'pinned.html',
        renderer: 'html',
        exports: ['html'],
        updatedAt: '2026-05-01T00:00:00.000Z',
      },
    });
    // Newer artifact - NOT in the active tab.
    await writeProjectFile(projectsRoot, PROJECT_ID, 'newer.html', '<p>newer body</p>', {
      artifactManifest: {
        version: 1,
        kind: 'html',
        title: 'Newer',
        entry: 'newer.html',
        renderer: 'html',
        exports: ['html'],
        updatedAt: '2026-05-07T00:00:00.000Z',
      },
    });
    setActiveTab(db, 'pinned.html');

    const out = await resolveCurrentArtifact(db, projectsRoot, PROJECT_ID);
    expect(out).not.toBeNull();
    expect(out!.name).toBe('pinned.html');
    expect(out!.body).toBe('<p>pinned body</p>');
  });

  it('falls through to newest .artifact.json when active tab points at a non-artifact file', async () => {
    const { db, projectsRoot } = setupResolverFixture();

    // README.md - no artifact sidecar - active tab points here.
    await writeProjectFile(projectsRoot, PROJECT_ID, 'README.md', '# notes\n');
    // The actual artifact - NOT in active tab.
    await writeProjectFile(projectsRoot, PROJECT_ID, 'design.html', '<p>design</p>', {
      artifactManifest: {
        version: 1,
        kind: 'html',
        title: 'Design',
        entry: 'design.html',
        renderer: 'html',
        exports: ['html'],
        updatedAt: '2026-05-07T00:00:00.000Z',
      },
    });
    setActiveTab(db, 'README.md');

    const out = await resolveCurrentArtifact(db, projectsRoot, PROJECT_ID);
    expect(out).not.toBeNull();
    expect(out!.name).toBe('design.html');
    expect(out!.body).toBe('<p>design</p>');
  });

  it('returns null when no active tab and no .artifact.json sidecars exist', async () => {
    const { db, projectsRoot } = setupResolverFixture();

    // README.md only - no artifact sidecars anywhere.
    await writeProjectFile(projectsRoot, PROJECT_ID, 'README.md', '# notes\n');

    const out = await resolveCurrentArtifact(db, projectsRoot, PROJECT_ID);
    expect(out).toBeNull();
  });

  it('reconciles an active HTML artifact that is missing its sidecar', async () => {
    const { db, projectsRoot } = setupResolverFixture();

    // Mirrors a resumed/Continue run that wrote the HTML deliverable but
    // terminated before durable artifact sidecar registration completed.
    await writeProjectFile(projectsRoot, PROJECT_ID, 'resumed.html', '<p>resumed</p>');
    setActiveTab(db, 'resumed.html');

    const out = await resolveCurrentArtifact(db, projectsRoot, PROJECT_ID);

    expect(out).not.toBeNull();
    expect(out!.name).toBe('resumed.html');
    expect(out!.body).toBe('<p>resumed</p>');
    expect(out!.manifest?.entry).toBe('resumed.html');
    expect(out!.manifest?.kind).toBe('html');
    const sidecarPath = path.join(projectsRoot, PROJECT_ID, 'resumed.html.artifact.json');
    expect(fs.existsSync(sidecarPath)).toBe(true);
    const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as {
      entry?: string;
      kind?: string;
      metadata?: { inferred?: boolean; reconciled?: boolean };
    };
    expect(sidecar.entry).toBe('resumed.html');
    expect(sidecar.kind).toBe('html');
    expect(sidecar.metadata?.inferred).toBe(true);
    expect(sidecar.metadata?.reconciled).toBe(true);
  });

  it('keeps a newer persisted artifact ahead of an older reconciled HTML file when no tab is active', async () => {
    const { db, projectsRoot } = setupResolverFixture();
    const projectDir = path.join(projectsRoot, PROJECT_ID);
    const staleHtmlMtime = new Date('2026-05-01T00:00:00.000Z');

    await writeProjectFile(projectsRoot, PROJECT_ID, 'newer.html', '<p>newer</p>', {
      artifactManifest: {
        version: 1,
        kind: 'html',
        title: 'Newer',
        entry: 'newer.html',
        renderer: 'html',
        exports: ['html'],
        updatedAt: '2026-05-07T00:00:00.000Z',
      },
    });
    await writeProjectFile(projectsRoot, PROJECT_ID, 'stale.html', '<p>stale</p>');
    fs.utimesSync(path.join(projectDir, 'stale.html'), staleHtmlMtime, staleHtmlMtime);

    const out = await resolveCurrentArtifact(db, projectsRoot, PROJECT_ID);

    expect(out).not.toBeNull();
    expect(out!.name).toBe('newer.html');
    expect(out!.body).toBe('<p>newer</p>');
    const sidecarPath = path.join(projectDir, 'stale.html.artifact.json');
    expect(fs.existsSync(sidecarPath)).toBe(true);
    const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as {
      updatedAt?: string;
      metadata?: { reconciled?: boolean };
    };
    expect(sidecar.metadata?.reconciled).toBe(true);
    expect(sidecar.updatedAt).toBe(staleHtmlMtime.toISOString());
  });

  // PR #832 P3 fix from @lefarcen: a malformed tabs row (e.g. an
  // attacker with DB write access setting tabs.name = `../../../etc/passwd`)
  // would otherwise cause path.join to compose a probe URL outside the
  // project dir before readProjectFile's path-safety check kicked in.
  // Post-fix: the resolver runs the tab name through validateProjectPath
  // first; an invalid name falls through to the newest-artifact branch.
  it('falls through (does not throw) when active tab name contains traversal segments', async () => {
    const { db, projectsRoot } = setupResolverFixture();

    // A real artifact exists.
    await writeProjectFile(projectsRoot, PROJECT_ID, 'design.html', '<p>real</p>', {
      artifactManifest: {
        version: 1,
        kind: 'html',
        title: 'Design',
        entry: 'design.html',
        renderer: 'html',
        exports: ['html'],
        updatedAt: '2026-05-07T00:00:00.000Z',
      },
    });
    // Inject a malformed tabs row directly via SQL — bypasses the
    // production tab-creation code path which would normally validate.
    db.prepare(
      `INSERT INTO tabs (project_id, name, position, is_active) VALUES (?, ?, 0, 1)`,
    ).run(PROJECT_ID, '../../../etc/passwd');

    const out = await resolveCurrentArtifact(db, projectsRoot, PROJECT_ID);
    // The resolver must NOT throw and must NOT return the malformed name.
    // It falls through to the newest-artifact branch and returns the
    // real artifact instead.
    expect(out).not.toBeNull();
    expect(out!.name).toBe('design.html');
  });
});

describe('buildSynthesisPrompt', () => {
  const FIXED_NOW = new Date('2026-05-07T14:00:00.000Z');
  const TRANSCRIPT_FIXTURE =
    JSON.stringify({ kind: 'header', schemaVersion: 2, projectId: 'p1', messageCount: 2 }) +
    '\n' +
    JSON.stringify({ kind: 'message', id: 'm1', role: 'user', blocks: [{ type: 'text', text: 'hi' }] }) +
    '\n' +
    JSON.stringify({ kind: 'message', id: 'm2', role: 'assistant', blocks: [{ type: 'text', text: 'hello' }] }) +
    '\n';

  it('includes the transcript JSONL verbatim and the generation context', () => {
    const out = buildSynthesisPrompt({
      projectId: 'p1',
      transcriptJsonl: TRANSCRIPT_FIXTURE,
      transcriptMessageCount: 2,
      designSystemId: 'shadcn',
      designSystemBody: '# shadcn\nminimal\n',
      artifact: { name: 'design.html', body: '<p>artifact</p>', manifest: null },
      now: FIXED_NOW,
    });

    expect(out.systemPrompt).toContain('# DESIGN.md');
    expect(out.systemPrompt).toContain('## Provenance');

    expect(out.userPrompt).toContain('## Transcript (JSONL)');
    expect(out.userPrompt).toContain(TRANSCRIPT_FIXTURE);
    expect(out.userPrompt).toContain('## Active design system: shadcn');
    expect(out.userPrompt).toContain('# shadcn\nminimal\n');
    expect(out.userPrompt).toContain('## Current artifact: design.html');
    expect(out.userPrompt).toContain('<p>artifact</p>');
    expect(out.userPrompt).toContain('Generated at: 2026-05-07T14:00:00.000Z');
    expect(out.userPrompt).toContain('Project ID: p1');
    expect(out.userPrompt).toContain('Transcript message count: 2');
    expect(out.userPrompt).toContain('Synthesize DESIGN.md per the system instructions.');
  });

  it('falls back to "none" + parenthetical when no design system is selected', () => {
    const out = buildSynthesisPrompt({
      projectId: 'p1',
      transcriptJsonl: TRANSCRIPT_FIXTURE,
      transcriptMessageCount: 2,
      designSystemId: null,
      designSystemBody: null,
      artifact: { name: 'design.html', body: '<p>artifact</p>', manifest: null },
      now: FIXED_NOW,
    });

    expect(out.userPrompt).toContain('## Active design system: none');
    expect(out.userPrompt).toContain('(no design system selected for this project)');
  });

  it('falls back to "none" + parenthetical when no artifact is in scope', () => {
    const out = buildSynthesisPrompt({
      projectId: 'p1',
      transcriptJsonl: TRANSCRIPT_FIXTURE,
      transcriptMessageCount: 2,
      designSystemId: 'shadcn',
      designSystemBody: '# shadcn\n',
      artifact: null,
      now: FIXED_NOW,
    });

    expect(out.userPrompt).toContain('## Current artifact: none');
    expect(out.userPrompt).toContain('(no artifact in scope for this finalize)');
  });
});

describe('callAnthropicWithRetry', () => {
  const baseParams = {
    apiKey: 'sk-test-key',
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-opus-4-7',
    maxTokens: 16000,
    systemPrompt: 'sys',
    userPrompt: 'usr',
    _sleepMs: async () => {},
  };

  function jsonResponse(status: number, body: any): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }
  function textResponse(status: number, body: string): Response {
    return new Response(body, { status });
  }

  it('throws FinalizeUpstreamError(401) on auth failure (no retry on 4xx non-429)', async () => {
    const fetchImpl = vi.fn(async () => textResponse(401, '{"error":{"type":"authentication_error","message":"invalid x-api-key"}}'));
    await expect(callAnthropicWithRetry({ ...baseParams, fetchImpl })).rejects.toMatchObject({
      name: 'FinalizeUpstreamError',
      status: 401,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('retries once on 429 and resolves when the second response succeeds', async () => {
    const ok = jsonResponse(200, { content: [{ type: 'text', text: 'DESIGN.md body' }], usage: { input_tokens: 1, output_tokens: 1 } });
    const fetchImpl = vi
      .fn<any, any>()
      .mockResolvedValueOnce(textResponse(429, '{"error":"rate limited"}'))
      .mockResolvedValueOnce(ok);

    const response = await callAnthropicWithRetry({ ...baseParams, fetchImpl });
    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('throws FinalizeUpstreamError(503) when both attempts return 5xx', async () => {
    const fetchImpl = vi
      .fn<any, any>()
      .mockResolvedValueOnce(textResponse(503, 'service unavailable'))
      .mockResolvedValueOnce(textResponse(503, 'service unavailable'));

    await expect(callAnthropicWithRetry({ ...baseParams, fetchImpl })).rejects.toMatchObject({
      name: 'FinalizeUpstreamError',
      status: 503,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('propagates AbortError from fetch when the signal is aborted', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      // Mirror native fetch's behavior: throw AbortError when init.signal is aborted.
      if (init?.signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      throw new Error('fetch should never be called with non-aborted signal in this test');
    });
    controller.abort();

    await expect(
      callAnthropicWithRetry({ ...baseParams, fetchImpl, signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('extractDesignMd', () => {
  it('concatenates text blocks in order', () => {
    const payload = {
      content: [
        { type: 'text', text: '# DESIGN.md\n## Summary\n' },
        { type: 'text', text: 'body continues here.\n' },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    expect(extractDesignMd(payload)).toBe('# DESIGN.md\n## Summary\nbody continues here.\n');
  });

  it('throws FinalizeUpstreamError(502) when the response shape has no content array', () => {
    expect(() => extractDesignMd({ unexpected: true })).toThrow(FinalizeUpstreamError);
    try {
      extractDesignMd({ unexpected: true });
    } catch (err: any) {
      expect(err.status).toBe(502);
    }
  });

  it('throws FinalizeUpstreamError(502) when content array has zero text blocks', () => {
    expect(() => extractDesignMd({ content: [{ type: 'tool_use', id: 'x', name: 'y', input: {} }] })).toThrow(FinalizeUpstreamError);
  });
});

describe('finalizeDesignPackage (pipeline integration)', () => {
  function setupPipeline(
    opts: { designSystemId?: string | null; designSystemBody?: string | null } = {},
  ): { db: any; projectsRoot: string; designSystemsRoot: string } {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-finalize-pipe-'));
    const designSystemsRoot = path.join(tempDir, 'design-systems');
    fs.mkdirSync(designSystemsRoot, { recursive: true });
    if (opts.designSystemId && opts.designSystemBody !== null) {
      fs.mkdirSync(path.join(designSystemsRoot, opts.designSystemId), { recursive: true });
      fs.writeFileSync(
        path.join(designSystemsRoot, opts.designSystemId, 'DESIGN.md'),
        opts.designSystemBody ?? '# default DESIGN.md\n',
      );
    }

    const db = openDatabase(tempDir);
    insertProject(db, {
      id: PROJECT_ID,
      name: 'Project',
      designSystemId: opts.designSystemId === undefined ? 'shadcn' : opts.designSystemId,
      createdAt: 1,
      updatedAt: 1,
    });
    projectsRoot = path.join(tempDir, 'projects');
    fs.mkdirSync(path.join(projectsRoot, PROJECT_ID), { recursive: true });

    insertConversation(db, {
      id: 'c1',
      projectId: PROJECT_ID,
      title: 'Greeting',
      createdAt: 100,
      updatedAt: 100,
    });
    upsertMessage(db, 'c1', {
      id: 'm1',
      role: 'user',
      content: '',
      events: [{ kind: 'text', text: 'design me a landing page' }],
    });
    upsertMessage(db, 'c1', {
      id: 'm2',
      role: 'assistant',
      content: '',
      events: [{ kind: 'text', text: 'here is the html' }],
    });

    return { db, projectsRoot, designSystemsRoot };
  }

  // Keep the host client, prompt synthesis, SQLite transcript and atomic writer
  // real. Only the supervised worker's parent channel is local to each test.
  function workspaceHost(...replies: (readonly string[] | Error)[]) {
    const channel = new EventEmitter();
    const send = vi.fn(({ id, kind }) => {
      if (kind !== 'request') return;
      const reply = replies.shift();
      if (!reply) return; // Hold the request open for cancellation tests.
      if (reply instanceof Error) {
        channel.emit('message', { kind: 'reply', id, error: reply.message });
        return;
      }
      const items = reply.map(text => ({ type: 'text', text }));
      channel.emit('message', {
        kind: 'reply',
        id,
        value: { output: { type: 'text-generate', finishReason: 'stop', items } },
      });
    });
    vi.stubGlobal('process', Object.create(process, {
      connected: { value: true },
      send: { value: send },
      on: { value: channel.on.bind(channel) },
      once: { value: channel.once.bind(channel) },
      off: { value: channel.off.bind(channel) },
    }));
    nimiHost.connectDesignWorker();
    onTestFinished(() => {
      channel.emit('disconnect');
      vi.unstubAllGlobals();
    });
    return send;
  }

  const workspaceOptions = { apiKey: '', model: 'Nimi' };

  it('writes DESIGN.md atomically on the happy path', async () => {
    const { db, projectsRoot, designSystemsRoot } = setupPipeline({
      designSystemId: 'shadcn',
      designSystemBody: '# shadcn\n## tone\nminimal, opinionated.\n',
    });

    workspaceHost(['# DESIGN.md\n## Summary\nA landing page.\n']);
    const result = await finalizeDesignPackage(db, projectsRoot, designSystemsRoot, PROJECT_ID, workspaceOptions);

    expect(result.designMdPath).toBe(path.join(projectsRoot, PROJECT_ID, 'DESIGN.md'));
    expect(fs.existsSync(result.designMdPath)).toBe(true);
    expect(fs.readFileSync(result.designMdPath, 'utf8')).toBe(
      '# DESIGN.md\n## Summary\nA landing page.\n',
    );
    // No leftover .tmp files.
    const dirEntries = fs.readdirSync(path.join(projectsRoot, PROJECT_ID));
    expect(dirEntries.filter((n) => n.startsWith('DESIGN.md.tmp.'))).toEqual([]);
    // Lock is released.
    expect(dirEntries).not.toContain('.finalize.lock');
  });

  it('sends only the synthesis prompts and token limit to Nimi even with a legacy provider option', async () => {
    const { db, projectsRoot, designSystemsRoot } = setupPipeline({
      designSystemId: 'shadcn',
      designSystemBody: '# shadcn\n',
    });
    const send = workspaceHost(['# DESIGN.md\n', '## Summary\nWorkspace synthesis.\n']);
    const fetchImpl = vi.fn();

    const result = await finalizeDesignPackage(db, projectsRoot, designSystemsRoot, PROJECT_ID, {
      ...workspaceOptions,
      protocol: 'google',
      fetchImpl,
    });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.model).toBe('Nimi');
    expect(result.inputTokens).toBeNull();
    expect(result.outputTokens).toBeNull();
    expect(fs.readFileSync(result.designMdPath, 'utf8')).toBe(
      '# DESIGN.md\n## Summary\nWorkspace synthesis.\n',
    );

    expect(send).toHaveBeenCalledTimes(1);
    const [request] = send.mock.calls[0]!;
    expect(request).toEqual({
      kind: 'request',
      id: expect.any(String),
      operation: 'design.turn',
      input: {
        maxTokens: 16000,
        messages: [
          { role: 'system', text: expect.stringContaining('# DESIGN.md') },
          { role: 'user', text: expect.stringContaining('Synthesize DESIGN.md') },
        ],
      },
    });
    const prompt = request.input.messages[1].text;
    expect(prompt).toContain('design me a landing page');
    expect(prompt).toContain('here is the html');
    expect(prompt).toContain('## Active design system: shadcn\n# shadcn');
  });

  it('response carries every documented field with correct types', async () => {
    const { db, projectsRoot, designSystemsRoot } = setupPipeline({
      designSystemId: 'shadcn',
      designSystemBody: '# shadcn\n',
    });
    const designMd = '# DESIGN.md\n设计\n';
    workspaceHost([designMd]);
    const result = await finalizeDesignPackage(db, projectsRoot, designSystemsRoot, PROJECT_ID, workspaceOptions);

    expect(typeof result.designMdPath).toBe('string');
    expect(result.bytesWritten).toBe(Buffer.byteLength(designMd, 'utf8'));
    expect(result.model).toBe('Nimi');
    expect(result.inputTokens).toBeNull();
    expect(result.outputTokens).toBeNull();
    expect(result.artifact).toBeNull(); // no artifact seeded
    expect(result.transcriptMessageCount).toBe(2);
    expect(result.designSystemId).toBe('shadcn');
  });

  it('emits design system "none" in the prompt when no design_system_id is set', async () => {
    const { db, projectsRoot, designSystemsRoot } = setupPipeline({
      designSystemId: null,
    });
    const send = workspaceHost(['# DESIGN.md\nbody\n']);
    const result = await finalizeDesignPackage(db, projectsRoot, designSystemsRoot, PROJECT_ID, workspaceOptions);

    expect(result.designSystemId).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    const [system, user] = send.mock.calls[0]![0].input.messages;
    expect(system.text).toContain('# DESIGN.md');
    expect(user.text).toContain('## Active design system: none');
    expect(user.text).toContain('(no design system selected for this project)');
  });

  it('throws FinalizePackageLockedError when .finalize.lock is already held', async () => {
    const { db, projectsRoot, designSystemsRoot } = setupPipeline();
    const lockPath = path.join(projectsRoot, PROJECT_ID, '.finalize.lock');
    fs.writeFileSync(lockPath, '');
    const send = workspaceHost(['# DESIGN.md\nbody\n']);

    await expect(
      finalizeDesignPackage(db, projectsRoot, designSystemsRoot, PROJECT_ID, workspaceOptions),
    ).rejects.toBeInstanceOf(FinalizePackageLockedError);

    expect(send).not.toHaveBeenCalled();
    // DESIGN.md must NOT have been written; the pre-existing lock prevented it.
    expect(fs.existsSync(path.join(projectsRoot, PROJECT_ID, 'DESIGN.md'))).toBe(false);

    // The pre-existing lock must remain — we did not own it, so we must not unlink.
    expect(fs.existsSync(lockPath)).toBe(true);
  });

  it('replaces an existing DESIGN.md atomically on a second finalize', async () => {
    const { db, projectsRoot, designSystemsRoot } = setupPipeline();
    const finalPath = path.join(projectsRoot, PROJECT_ID, 'DESIGN.md');

    workspaceHost(['# DESIGN.md\nfirst run\n'], ['# DESIGN.md\nsecond run\n']);
    await finalizeDesignPackage(db, projectsRoot, designSystemsRoot, PROJECT_ID, workspaceOptions);
    expect(fs.readFileSync(finalPath, 'utf8')).toBe('# DESIGN.md\nfirst run\n');

    // Inject a sentinel between finalize calls.
    fs.writeFileSync(finalPath, 'sentinel\n');
    expect(fs.readFileSync(finalPath, 'utf8')).toBe('sentinel\n');

    await finalizeDesignPackage(db, projectsRoot, designSystemsRoot, PROJECT_ID, workspaceOptions);
    expect(fs.readFileSync(finalPath, 'utf8')).toBe('# DESIGN.md\nsecond run\n');
  });

  it('cleans up the partial temp file and lock on a write error', async () => {
    const { db, projectsRoot, designSystemsRoot } = setupPipeline();
    workspaceHost(['# DESIGN.md\nbody\n']);

    // Fail after creating the temporary file so cleanup has real work to do.
    const realWrite = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementation((p: any, ...rest: any[]) => {
      if (typeof p === 'string' && p.includes('DESIGN.md.tmp.')) {
        realWrite(p, 'partial');
        throw new Error('disk full');
      }
      return (realWrite as any)(p, ...rest);
    });

    await expect(
      finalizeDesignPackage(db, projectsRoot, designSystemsRoot, PROJECT_ID, workspaceOptions),
    ).rejects.toThrow(/disk full/);

    const dirEntries = fs.readdirSync(path.join(projectsRoot, PROJECT_ID));
    expect(dirEntries.filter((n) => n.startsWith('DESIGN.md.tmp.'))).toEqual([]);
    expect(dirEntries).not.toContain('DESIGN.md');
    expect(dirEntries).not.toContain('.finalize.lock');
  });

  it('honors a custom Nimi token limit without provider credentials or a base URL', async () => {
    const { db, projectsRoot, designSystemsRoot } = setupPipeline();
    const send = workspaceHost(['# DESIGN.md\n']);

    await finalizeDesignPackage(db, projectsRoot, designSystemsRoot, PROJECT_ID, {
      ...workspaceOptions,
      maxTokens: 4096,
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({
      operation: 'design.turn',
      input: { maxTokens: 4096 },
    });
  });

  // PR #832 P1 fix from @lefarcen: imported-folder projects (created via
  // /api/import/folder) carry metadata.baseDir which redirects file IO to
  // the user's actual folder. Pre-fix, the pipeline called projectDir()
  // unconditionally so DESIGN.md landed in the hidden .od/projects/<id>
  // dir instead of metadata.baseDir; the resolver also missed the user's
  // real artifacts. Post-fix, both call sites use resolveProjectDir.
  it('writes DESIGN.md under metadata.baseDir for imported-folder projects', async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-finalize-imported-'));
    const designSystemsRoot = path.join(tempDir, 'design-systems');
    fs.mkdirSync(designSystemsRoot, { recursive: true });
    fs.mkdirSync(path.join(designSystemsRoot, 'shadcn'), { recursive: true });
    fs.writeFileSync(path.join(designSystemsRoot, 'shadcn', 'DESIGN.md'), '# shadcn\n');

    // The user's actual folder lives outside .od/projects/.
    const userFolder = path.join(tempDir, 'user-imported-folder');
    fs.mkdirSync(userFolder, { recursive: true });

    const db = openDatabase(tempDir);
    insertProject(db, {
      id: PROJECT_ID,
      name: 'Imported',
      designSystemId: 'shadcn',
      metadata: { baseDir: userFolder },
      createdAt: 1,
      updatedAt: 1,
    });
    projectsRoot = path.join(tempDir, 'projects');
    fs.mkdirSync(path.join(projectsRoot, PROJECT_ID), { recursive: true });

    insertConversation(db, {
      id: 'c1',
      projectId: PROJECT_ID,
      title: 't',
      createdAt: 100,
      updatedAt: 100,
    });
    upsertMessage(db, 'c1', {
      id: 'm1',
      role: 'user',
      content: '',
      events: [{ kind: 'text', text: 'hi' }],
    });

    workspaceHost(['# DESIGN.md\nimported folder body\n']);
    const result = await finalizeDesignPackage(db, projectsRoot, designSystemsRoot, PROJECT_ID, workspaceOptions);

    // DESIGN.md must land in the user's actual folder, NOT the hidden
    // `.od/projects/<id>` dir.
    expect(result.designMdPath).toBe(path.join(userFolder, 'DESIGN.md'));
    expect(fs.existsSync(result.designMdPath)).toBe(true);
    expect(fs.readFileSync(result.designMdPath, 'utf8')).toBe(
      '# DESIGN.md\nimported folder body\n',
    );
    // The hidden daemon data dir should NOT have a DESIGN.md.
    expect(fs.existsSync(path.join(projectsRoot, PROJECT_ID, 'DESIGN.md'))).toBe(false);
  });

  it.each([
    ['a rejected design turn', new Error('Workspace generation failed'), 'Workspace generation failed'],
    ['empty text', ['  \n'], 'Nimi returned no text'],
  ] as const)('preserves the previous DESIGN.md and releases the lock on %s', async (_label, reply, message) => {
    const { db, projectsRoot, designSystemsRoot } = setupPipeline();
    const dir = path.join(projectsRoot, PROJECT_ID);
    const finalPath = path.join(dir, 'DESIGN.md');
    fs.writeFileSync(finalPath, 'previous\n');
    const send = workspaceHost(reply);

    await expect(
      finalizeDesignPackage(db, projectsRoot, designSystemsRoot, PROJECT_ID, workspaceOptions),
    ).rejects.toThrow(message);

    expect(send).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(finalPath, 'utf8')).toBe('previous\n');
    const entries = fs.readdirSync(dir);
    expect(entries.filter(name => name.startsWith('DESIGN.md.tmp.'))).toEqual([]);
    expect(entries).not.toContain('.finalize.lock');
  });

  it('cancels the pending Nimi turn on timeout even with a live caller signal', async () => {
    const { db, projectsRoot, designSystemsRoot } = setupPipeline();
    const caller = new AbortController();
    const send = workspaceHost();
    const generate = vi.spyOn(nimiHost, 'generateWorkspaceText');

    // AbortSignal.timeout uses a native deadline outside Vitest's fake clock.
    // Wait for the actual cancellation of the outstanding IPC request.
    await expect(
      finalizeDesignPackage(db, projectsRoot, designSystemsRoot, PROJECT_ID, {
        ...workspaceOptions,
        signal: caller.signal,
        timeoutMs: 50,
      }),
    ).rejects.toMatchObject({ name: 'TimeoutError' });

    expect(caller.signal.aborted).toBe(false);
    const signal = generate.mock.calls[0]![2];
    expect(signal.aborted).toBe(true);
    expect(signal.reason.name).toBe('TimeoutError');
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]![0].kind).toBe('request');
    expect(send.mock.calls[1]![0]).toEqual({ kind: 'cancel', id: send.mock.calls[0]![0].id });
    const entries = fs.readdirSync(path.join(projectsRoot, PROJECT_ID));
    expect(entries).not.toContain('DESIGN.md');
    expect(entries).not.toContain('.finalize.lock');
  });

  it('rejects a pre-aborted caller before sending a Nimi turn', async () => {
    const { db, projectsRoot, designSystemsRoot } = setupPipeline();
    const caller = new AbortController();
    caller.abort();
    const send = workspaceHost(['# DESIGN.md\n']);

    await expect(
      finalizeDesignPackage(db, projectsRoot, designSystemsRoot, PROJECT_ID, {
        ...workspaceOptions,
        signal: caller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(send).not.toHaveBeenCalled();
    const entries = fs.readdirSync(path.join(projectsRoot, PROJECT_ID));
    expect(entries).not.toContain('DESIGN.md');
    expect(entries).not.toContain('.finalize.lock');
  });
});

describe('POST /api/projects/:id/finalize/:provider — HTTP-layer validation', () => {
  let server: http.Server;
  let serverBaseUrl: string;

  beforeAll(async () => {
    const { startServer } = await import('../src/server.js');
    const started = (await startServer({ port: 0, returnServer: true })) as unknown as {
      url: string;
      server: http.Server;
    };
    serverBaseUrl = started.url;
    server = started.server;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
  });

  function postJson(route: string, body: unknown): Promise<Response> {
    return fetch(`${serverBaseUrl}/api/projects${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it.each(['not-a-url', 'http://10.0.0.1', 'https://example.invalid'])(
    'rejects the legacy provider route before handling baseUrl %s',
    async baseUrl => {
      const generate = vi.spyOn(nimiHost, 'generateWorkspaceText');
      const res = await postJson('/p1/finalize/anthropic', { baseUrl });
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error.code).toBe('NOT_FOUND');
      expect(body.error.message).toContain('Nimi');
      expect(generate).not.toHaveBeenCalled();
    },
  );

  it.each([0, -1, '4096'])('rejects invalid maxTokens %j on the Nimi route', async maxTokens => {
    const res = await postJson('/p1/finalize/nimi', { maxTokens });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('BAD_REQUEST');
    expect(body.error.message).toContain('maxTokens');
  });

  it('finalizes through Nimi without a provider key and forwards the requested limit', async () => {
    const created = await postJson('', { id: 'finalize-nimi', name: 'Finalize through Nimi' });
    expect(created.ok).toBe(true);
    const generate = vi.spyOn(nimiHost, 'generateWorkspaceText').mockResolvedValue('# DESIGN.md\n');
    const res = await postJson('/finalize-nimi/finalize/nimi', { maxTokens: 2048 });
    expect(res.status).toBe(200);
    const result = await res.json();
    expect(result.model).toBe('Nimi');
    expect(fs.readFileSync(result.designMdPath, 'utf8')).toBe('# DESIGN.md\n');
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledWith(
      expect.stringContaining('# DESIGN.md'),
      expect.stringContaining('Project ID: finalize-nimi'),
      expect.any(AbortSignal),
      2048,
    );
  });

  it('rejects an unsafe project id on the Nimi route before any database or file access', async () => {
    const res = await postJson('/bad!id/finalize/nimi', {});
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('BAD_REQUEST');
    expect(body.error.message.toLowerCase()).toContain('project id');
  });
});

// Path-traversal regression coverage flagged by @lefarcen on PR #832.
//
// The threat: pre-fix `isSafeId` regex `/^[A-Za-z0-9._-]{1,128}$/` allowed
// pure-dot ids (`.`, `..`, `...`) because `.` is in the character class.
// `projectDir` and `resolveProjectDir` both delegated to `isSafeId` so they
// inherited the hole; an id of `..` would resolve to the PARENT of
// `.od/projects/` via `path.join`. The HTTP layer happens to reject this
// today because Express normalizes `%2e%2e` to `..` and collapses the
// path before the route handler sees it (yielding 404), but a direct CLI
// or scripted caller would still reach the function and trigger the
// traversal — and a stored project row whose id is `..` would also slip
// past `isSafeId` checks downstream of the handler.
//
// Unit-test isSafeId directly so the hole stays closed regardless of
// which call site is exercised.
describe('isSafeId — path-traversal regression', () => {
  it('rejects a single dot', () => {
    expect(isSafeId('.')).toBe(false);
  });
  it('rejects a double dot (parent-traversal)', () => {
    expect(isSafeId('..')).toBe(false);
  });
  it('rejects three or more dots', () => {
    expect(isSafeId('...')).toBe(false);
    expect(isSafeId('....')).toBe(false);
  });
  it('rejects characters outside [A-Za-z0-9._-]', () => {
    expect(isSafeId('bad!id')).toBe(false);
    expect(isSafeId('a/b')).toBe(false);
    expect(isSafeId('a\\b')).toBe(false);
    expect(isSafeId(' leading-space')).toBe(false);
  });
  it('rejects empty string and >128 chars', () => {
    expect(isSafeId('')).toBe(false);
    expect(isSafeId('a'.repeat(129))).toBe(false);
  });
  it('rejects non-string inputs', () => {
    expect(isSafeId(null as any)).toBe(false);
    expect(isSafeId(undefined as any)).toBe(false);
    expect(isSafeId(42 as any)).toBe(false);
  });
  it('accepts valid ids including dots in the middle', () => {
    expect(isSafeId('project-1')).toBe(true);
    expect(isSafeId('my-project.v2')).toBe(true);
    expect(isSafeId('818cf7a8-8399-4220-a507-07802d8842a8')).toBe(true);
    expect(isSafeId('a')).toBe(true);
    expect(isSafeId('a.b.c')).toBe(true); // mixed-content with dots is fine
  });
});
