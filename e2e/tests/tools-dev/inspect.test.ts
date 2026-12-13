// @vitest-environment node

import { randomUUID } from 'node:crypto';

import { describe, expect, test } from 'vitest';

import { requestJson, requestText } from '@/vitest/http';
import { createMockOpenAiServer } from '@/vitest/mock-openai';
import { createSmokeSuite } from '@/vitest/suite';

type HealthResponse = {
  ok?: unknown;
  service?: unknown;
  version?: unknown;
};

type ProjectResponse = {
  project: {
    id: string;
    metadata?: {
      kind?: string;
    };
    name: string;
  };
};

type ProjectFilesResponse = {
  files: Array<{
    artifactManifest?: {
      kind?: string;
      renderer?: string;
      status?: string;
      title?: string;
    };
    kind?: string;
    name: string;
    size: number;
  }>;
};

describe('tools-dev pure inspect smoke', () => {
  test('persists an artifact in the isolated daemon without exposing direct provider probes', async () => {
    const suite = await createSmokeSuite('tools-dev-provider');
    const mock = await createMockOpenAiServer({ model: 'e2e-smoke-model' });

    try {
      await suite.with.toolsDev(
        async ({ runtime, status, webUrl }) => {
          const health = await requestJson<HealthResponse>(webUrl, '/api/health');
          expect(health.ok).toBe(true);
          expect(health.version).toEqual(expect.any(String));

          const config = await requestJson<{ config: Record<string, unknown> }>(webUrl, '/api/app-config', {
            body: {
              agentId: null,
              agentModels: {},
              onboardingCompleted: true,
              privacyDecisionAt: Date.now(),
              telemetry: { artifactManifest: true, content: false, metrics: false },
            },
            method: 'PUT',
          });
          expect(config.config.onboardingCompleted).toBe(true);

          const project = await requestJson<ProjectResponse>(webUrl, '/api/projects', {
            body: {
              id: randomUUID(),
              name: 'Pure inspect smoke project',
              metadata: { kind: 'prototype' },
              pendingPrompt: 'Create a deterministic inspect smoke artifact',
            },
          });
          expect(project.project.id).toEqual(expect.any(String));
          expect(project.project.metadata?.kind).toBe('prototype');

          const file = await requestJson<{ file: { name: string; size: number } }>(
            webUrl,
            `/api/projects/${encodeURIComponent(project.project.id)}/files`,
            {
              body: {
                artifactManifest: {
                  entry: 'index.html',
                  exports: ['html'],
                  kind: 'html',
                  renderer: 'html',
                  status: 'complete',
                  title: 'Pure Inspect Smoke Artifact',
                  version: 1,
                },
                content: '<!doctype html><html><body><main data-e2e="pure-inspect-smoke">ok</main></body></html>',
                name: 'index.html',
              },
            },
          );
          expect(file.file.name).toBe('index.html');
          expect(file.file.size).toBeGreaterThan(0);

          const files = await requestJson<ProjectFilesResponse>(webUrl, `/api/projects/${encodeURIComponent(project.project.id)}/files`);
          const indexFile = files.files.find((entry) => entry.name === 'index.html');
          expect(indexFile?.artifactManifest?.title).toBe('Pure Inspect Smoke Artifact');
          expect(indexFile?.artifactManifest?.renderer).toBe('html');

          const rawHtml = await requestText(webUrl, `/api/projects/${encodeURIComponent(project.project.id)}/raw/index.html`);
          expect(rawHtml).toContain('data-e2e="pure-inspect-smoke"');

          // The Nimi workspace has no browser-supplied provider connection
          // or catalog endpoint. Neither request may reach the mock provider.
          const probes = [];
          for (const path of ['/api/test/connection', '/api/provider/models']) {
            const response = await fetch(new URL(path, webUrl), {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                apiKey: 'sk-e2e-placeholder',
                baseUrl: mock.baseUrl,
                mode: 'provider',
                model: 'e2e-smoke-model',
                protocol: 'openai',
              }),
            });
            await response.body?.cancel();
            expect(response.status, path).toBe(404);
            probes.push({ path, status: response.status });
          }
          expect(mock.requests()).toEqual([]);

          await suite.report.json('summary.json', {
            probes,
            files: files.files.map((entry) => ({
              artifactManifest: entry.artifactManifest,
              kind: entry.kind,
              name: entry.name,
              size: entry.size,
            })),
            health,
            mockRequests: mock.requests().map((request) => ({
              body: request.body,
              method: request.method,
              path: request.path,
              receivedAt: request.receivedAt,
            })),
            namespace: suite.namespace,
            project: project.project,
            runtime: {
              daemonPort: runtime.daemonPort,
              webPort: runtime.webPort,
              webUrl,
            },
            status,
          });
        },
        {
          onFailure: async () => {
            await suite.writeScratchJson('failure/mock-requests.json', mock.requests());
          },
        },
      );
    } finally {
      await mock.close();
    }
  }, 180_000);
});
