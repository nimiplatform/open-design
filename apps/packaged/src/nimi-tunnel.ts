import http, { type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  REMOTE_TUNNEL_STREAM_KIND,
  matchTunnelRoute,
  type RemoteTunnelRouteRule,
} from '@nimiplatform/kit/shell/electron/main';

export type OpenDesignManifestTunnelRoute = Readonly<{
  path: string;
  methods?: readonly string[];
  kind: 'http' | 'websocket';
}>;

export type OpenDesignProjectSummary = Readonly<{
  id: string;
  name?: string;
  workspaceId?: string | null;
  metadata?: Readonly<{
    baseDir?: string | null;
    linkedDirs?: readonly unknown[] | null;
    fromTrustedPicker?: unknown;
    orchestratorWorkspace?: unknown;
  }> | null;
}>;

/**
 * Canonical pc-app-tunnel route allowlist for OpenDesign.
 * Must stay 1:1 with `remote_access.routes` in `nimi.app.yaml`.
 * Strictly excludes `/api/mcp/*`, `/api/tools/*`, `/api/system/*`, `/api/admin/*`,
 * `/api/terminal/*`, `/api/daemon/*`, `/api/v1/*`, and wildcard API prefixes.
 */
export const OPEN_DESIGN_MANIFEST_TUNNEL_ROUTES: readonly OpenDesignManifestTunnelRoute[] = Object.freeze([
  { path: '/api/health', methods: ['GET'], kind: 'http' },
  { path: '/api/projects', methods: ['GET', 'POST'], kind: 'http' },
  { path: '/api/projects/:id/conversations', methods: ['GET'], kind: 'http' },
  { path: '/api/projects/:id/conversations/:conversationId/messages', methods: ['GET'], kind: 'http' },
  { path: '/api/projects/:id/files', methods: ['GET'], kind: 'http' },
  { path: '/api/projects/:id/raw/:file', methods: ['GET'], kind: 'http' },
  { path: '/api/projects/:id/raw/:dir/:file', methods: ['GET'], kind: 'http' },
  { path: '/api/projects/:id/raw/:dir/:subdir/:file', methods: ['GET'], kind: 'http' },
  { path: '/api/projects/:id/raw/:d1/:d2/:d3/:file', methods: ['GET'], kind: 'http' },
  { path: '/api/projects/:id/events', methods: ['GET'], kind: 'http' },
  { path: '/api/runs', methods: ['POST'], kind: 'http' },
  { path: '/api/runs/:id', methods: ['GET'], kind: 'http' },
  { path: '/api/runs/:id/cancel', methods: ['POST'], kind: 'http' },
]);

export const OPEN_DESIGN_TUNNEL_ROUTES: readonly RemoteTunnelRouteRule[] = Object.freeze(
  OPEN_DESIGN_MANIFEST_TUNNEL_ROUTES.map((entry) => Object.freeze({
    path: entry.path,
    methods: Object.freeze(entry.kind === 'websocket' ? [] : [...(entry.methods ?? [])]),
    websocket: entry.kind === 'websocket',
  })),
);

export type OpenDesignTunnelForwarder = Readonly<{
  baseUrl: string;
  close: () => Promise<void>;
}>;

/**
 * Matches the legacy `nimi-integration.ts` personal project predicate:
 * only personal managed projects (`!workspaceId && !metadata?.baseDir`) may be
 * enumerated, read, or targeted by remote tunnel requests. Imported OS folders
 * and team workspace projects are strictly forbidden over the remote tunnel.
 */
export function isPersonalOpenDesignProject(project: OpenDesignProjectSummary | null | undefined): boolean {
  if (!project || typeof project.id !== 'string' || project.id.length === 0) return false;
  if (project.workspaceId) return false;
  if (project.metadata?.baseDir) return false;
  return true;
}

const REJECTED_BROWSER_HEADERS = new Set(['origin', 'referer', 'cookie', 'authorization']);
const MAX_CREATE_PROJECT_BODY_BYTES = 256 * 1024;
const MAX_CREATE_RUN_BODY_BYTES = 1024 * 1024;
const MAX_CANCEL_RUN_BODY_BYTES = 64 * 1024;
const PROJECT_ROUTE_RE = /^\/api\/projects\/([^/]+)(?:\/|$)/;
const RUN_STATUS_ROUTE_RE = /^\/api\/runs\/([^/]+)$/;
const RUN_CANCEL_ROUTE_RE = /^\/api\/runs\/([^/]+)\/cancel$/;

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body too large.');
  }
}

class InvalidJsonBodyError extends Error {
  constructor() {
    super('Request body must be valid JSON.');
  }
}

function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  return remoteAddress === '127.0.0.1' || remoteAddress === '::ffff:127.0.0.1';
}

function hasForbiddenBrowserHeader(headers: IncomingHttpHeaders): boolean {
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (
      REJECTED_BROWSER_HEADERS.has(lower)
      || lower.startsWith('sec-fetch-')
      || lower.startsWith('x-od-workspace-')
    ) {
      return true;
    }
  }
  return false;
}

function buildForwardedHeaders(
  incoming: IncomingHttpHeaders,
  targetHost: string,
  token: string,
  bufferedBodyLength?: number,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [rawKey, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (
      key === 'x-open-design-workspace'
      || key.startsWith('x-od-workspace-')
      || key === 'host'
      || key === 'connection'
      || key === 'upgrade'
      || key === 'keep-alive'
      || REJECTED_BROWSER_HEADERS.has(key)
      || (bufferedBodyLength !== undefined && (key === 'content-length' || key === 'transfer-encoding'))
    ) {
      continue;
    }
    out[key] = value;
  }
  out.host = targetHost;
  out['x-open-design-workspace'] = `Bearer ${token}`;
  if (bufferedBodyLength !== undefined) {
    out['content-length'] = String(bufferedBodyLength);
  }
  return out;
}

function filterUpstreamResponseHeaders(
  incoming: IncomingHttpHeaders,
  dropBodyFraming = false,
): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (lower === 'set-cookie' || lower === 'location' || lower === 'transfer-encoding') continue;
    if (dropBodyFraming && (lower === 'content-length' || lower === 'content-encoding')) continue;
    headers[key] = value;
  }
  return headers;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  if (!res.headersSent) {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(body.byteLength),
      'cache-control': 'no-store',
    });
  }
  res.end(body);
}

function decodeSafeSegment(segment: string): string | null {
  try {
    const decoded = decodeURIComponent(segment);
    if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (err?: Error, buf?: Buffer) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(buf!);
    };
    req.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.byteLength;
      if (total > maxBytes) {
        req.destroy();
        finish(new PayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => finish(undefined, Buffer.concat(chunks)));
    req.on('error', (err) => finish(err));
    req.on('aborted', () => finish(new Error('Request aborted.')));
  });
}

async function readJsonRequestBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ raw: Buffer; parsed: unknown }> {
  const raw = await readRequestBody(req, maxBytes);
  try {
    return { raw, parsed: JSON.parse(raw.toString('utf8')) };
  } catch {
    throw new InvalidJsonBodyError();
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const ALLOWED_CREATE_PROJECT_KEYS = new Set(['id', 'name', 'description', 'metadata']);
const FORBIDDEN_PROJECT_METADATA_KEYS = new Set([
  'baseDir',
  'linkedDirs',
  'fromTrustedPicker',
  'orchestratorWorkspace',
  'templateId',
  'exampleReference',
  'appliedPluginSnapshotId',
  'pluginSource',
  'workspaceId',
  'projectLocationId',
  'skillCatalogScope',
  'designSystemCatalogScope',
  '__proto__',
  'constructor',
  'prototype',
]);
const ALLOWED_CREATE_RUN_KEYS = new Set([
  'projectId',
  'conversationId',
  'agentId',
  'sessionMode',
  'message',
  'currentPrompt',
  'clientRequestId',
]);

function sanitizePersonalCreateProjectPayload(parsed: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(parsed)) return null;
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_CREATE_PROJECT_KEYS.has(key)) {
      return null;
    }
  }
  const safe: Record<string, unknown> = {};
  if (parsed.id !== undefined) {
    if (typeof parsed.id !== 'string' || parsed.id.length === 0) return null;
    safe.id = parsed.id;
  }
  if (parsed.name !== undefined) {
    if (typeof parsed.name !== 'string') return null;
    safe.name = parsed.name;
  }
  if (parsed.description !== undefined) {
    if (typeof parsed.description !== 'string') return null;
    safe.description = parsed.description;
  }
  if (parsed.metadata !== undefined) {
    if (!isPlainRecord(parsed.metadata)) return null;
    const safeMetadata: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed.metadata)) {
      if (FORBIDDEN_PROJECT_METADATA_KEYS.has(key)) {
        return null;
      }
      if (key === 'kind' && typeof value === 'string' && value.trim().toLowerCase() === 'template') {
        return null;
      }
      safeMetadata[key] = value;
    }
    safe.metadata = safeMetadata;
  }
  safe.projectLocationId = 'default';
  return safe;
}

function sanitizePersonalCreateRunPayload(
  parsed: unknown,
): { projectId: string; payload: Record<string, unknown> } | null {
  if (!isPlainRecord(parsed)) return null;
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_CREATE_RUN_KEYS.has(key)) {
      return null;
    }
  }
  if (typeof parsed.projectId !== 'string' || parsed.projectId.length === 0) {
    return null;
  }
  const safe: Record<string, unknown> = {};
  for (const key of ALLOWED_CREATE_RUN_KEYS) {
    if (parsed[key] !== undefined) {
      safe[key] = parsed[key];
    }
  }
  return { projectId: parsed.projectId, payload: safe };
}

type UpstreamFetchResult = Readonly<{
  status: number;
  headers: IncomingHttpHeaders;
  rawBody: Buffer;
  json: unknown;
}>;

async function fetchUpstreamInternal(
  targetPort: number,
  targetHost: string,
  token: string,
  reqPath: string,
): Promise<UpstreamFetchResult> {
  return await new Promise<UpstreamFetchResult>((resolve, reject) => {
    const upstreamReq = http.request(
      {
        hostname: '127.0.0.1',
        port: targetPort,
        method: 'GET',
        path: reqPath,
        headers: {
          host: targetHost,
          'x-open-design-workspace': `Bearer ${token}`,
          accept: 'application/json',
        },
      },
      (upstreamRes) => {
        const chunks: Buffer[] = [];
        upstreamRes.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
        });
        upstreamRes.on('end', () => {
          const rawBody = Buffer.concat(chunks);
          let json: unknown = null;
          try {
            json = JSON.parse(rawBody.toString('utf8'));
          } catch {
            json = null;
          }
          resolve({
            status: upstreamRes.statusCode ?? 502,
            headers: upstreamRes.headers,
            rawBody,
            json,
          });
        });
        upstreamRes.on('error', reject);
      },
    );
    upstreamReq.on('error', reject);
    upstreamReq.end();
  });
}

/**
 * Localhost-only reverse proxy used exclusively as the `baseUrl` target of Kit's
 * `startLocalAppTunnel()`. It enforces the exact OpenDesign route allowlist,
 * restricts all remote project/run operations to personal managed projects
 * (`!workspaceId && !metadata?.baseDir`), and injects the private per-session
 * `X-Open-Design-Workspace` bearer header so the daemon retains its loopback
 * authentication boundary while rejecting browser CSRF.
 */
export async function createOpenDesignTunnelForwarder(options: {
  readonly targetOrigin: string;
  readonly token: string;
  readonly routes?: readonly RemoteTunnelRouteRule[];
}): Promise<OpenDesignTunnelForwarder> {
  const target = new URL(options.targetOrigin);
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || !target.port) {
    throw new Error('OpenDesign tunnel forwarder targetOrigin must be http://127.0.0.1:<port>');
  }
  const routes = options.routes ?? OPEN_DESIGN_TUNNEL_ROUTES;
  const targetPort = Number(target.port);
  const targetHost = target.host;
  let boundHost = '';
  let closed = false;

  const isAuthorizedTunnelRequest = (req: IncomingMessage): boolean => {
    if (closed) return false;
    if (!isLoopbackAddress(req.socket.remoteAddress)) return false;
    if (!boundHost || req.headers.host !== boundHost) return false;
    if (hasForbiddenBrowserHeader(req.headers)) return false;
    const method = (req.method ?? 'GET').toUpperCase();
    const pathAndQuery = req.url ?? '';
    return matchTunnelRoute(routes, REMOTE_TUNNEL_STREAM_KIND.HTTP, method, pathAndQuery);
  };

  const fetchPersonalProjectCatalog = async (): Promise<{
    payload: Record<string, unknown>;
    personalIds: Set<string>;
    headers: IncomingHttpHeaders;
  } | null> => {
    const response = await fetchUpstreamInternal(targetPort, targetHost, options.token, '/api/projects');
    if (response.status !== 200 || !isPlainRecord(response.json) || !Array.isArray(response.json.projects)) {
      return null;
    }
    const personalProjects = (response.json.projects as OpenDesignProjectSummary[]).filter(isPersonalOpenDesignProject);
    const personalIds = new Set(personalProjects.map((project) => project.id));
    return {
      payload: { ...response.json, projects: personalProjects },
      personalIds,
      headers: response.headers,
    };
  };

  const forwardToUpstream = (req: IncomingMessage, res: ServerResponse, bufferedBody?: Buffer): void => {
    const upstreamReq = http.request(
      {
        hostname: '127.0.0.1',
        port: targetPort,
        method: req.method,
        path: req.url,
        headers: buildForwardedHeaders(
          req.headers,
          targetHost,
          options.token,
          bufferedBody?.byteLength,
        ),
      },
      (upstreamRes) => {
        if (res.destroyed) {
          upstreamRes.destroy();
          return;
        }
        const headers = filterUpstreamResponseHeaders(upstreamRes.headers, false);
        res.writeHead(upstreamRes.statusCode ?? 502, headers);
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on('error', () => {
      sendJson(res, 502, { error: 'OpenDesign workspace daemon unavailable.' });
    });
    req.on('aborted', () => upstreamReq.destroy());
    res.on('close', () => {
      if (!res.writableEnded) upstreamReq.destroy();
    });
    if (bufferedBody !== undefined) {
      upstreamReq.end(bufferedBody);
    } else {
      req.resume();
      req.pipe(upstreamReq);
    }
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!isAuthorizedTunnelRequest(req)) {
      sendJson(res, 403, { error: 'Route forbidden by Nimi tunnel allowlist.' });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    if (method === 'GET' && pathname === '/api/health') {
      forwardToUpstream(req, res);
      return;
    }

    if (method === 'GET' && pathname === '/api/projects') {
      const catalog = await fetchPersonalProjectCatalog();
      if (!catalog) {
        sendJson(res, 502, { error: 'OpenDesign workspace daemon unavailable.' });
        return;
      }
      const body = Buffer.from(JSON.stringify(catalog.payload), 'utf8');
      const headers = filterUpstreamResponseHeaders(catalog.headers, true);
      headers['content-type'] = 'application/json; charset=utf-8';
      headers['content-length'] = String(body.byteLength);
      headers['cache-control'] = 'no-store';
      res.writeHead(200, headers);
      res.end(body);
      return;
    }

    if (method === 'POST' && pathname === '/api/projects') {
      const { parsed } = await readJsonRequestBody(req, MAX_CREATE_PROJECT_BODY_BYTES);
      const sanitized = sanitizePersonalCreateProjectPayload(parsed);
      if (!sanitized) {
        sendJson(res, 403, { error: 'Only personal managed projects may be created through the Nimi tunnel.' });
        return;
      }
      const enforcedBody = Buffer.from(JSON.stringify(sanitized), 'utf8');
      forwardToUpstream(req, res, enforcedBody);
      return;
    }

    const projectMatch = PROJECT_ROUTE_RE.exec(pathname);
    if (projectMatch) {
      req.pause();
      const projectId = decodeSafeSegment(projectMatch[1]!);
      if (!projectId) {
        sendJson(res, 403, { error: 'Project is not accessible through the Nimi remote tunnel.' });
        return;
      }
      const catalog = await fetchPersonalProjectCatalog();
      if (!catalog) {
        sendJson(res, 502, { error: 'OpenDesign workspace daemon unavailable.' });
        return;
      }
      if (!catalog.personalIds.has(projectId)) {
        sendJson(res, 403, { error: 'Project is not accessible through the Nimi remote tunnel.' });
        return;
      }
      forwardToUpstream(req, res);
      return;
    }

    if (method === 'POST' && pathname === '/api/runs') {
      const { parsed } = await readJsonRequestBody(req, MAX_CREATE_RUN_BODY_BYTES);
      const sanitized = sanitizePersonalCreateRunPayload(parsed);
      if (!sanitized) {
        sendJson(res, 403, { error: 'Run request is not allowed through the Nimi remote tunnel.' });
        return;
      }
      const catalog = await fetchPersonalProjectCatalog();
      if (!catalog) {
        sendJson(res, 502, { error: 'OpenDesign workspace daemon unavailable.' });
        return;
      }
      if (!catalog.personalIds.has(sanitized.projectId)) {
        sendJson(res, 403, { error: 'Project is not accessible through the Nimi remote tunnel.' });
        return;
      }
      forwardToUpstream(req, res, Buffer.from(JSON.stringify(sanitized.payload), 'utf8'));
      return;
    }

    const runStatusMatch = method === 'GET' ? RUN_STATUS_ROUTE_RE.exec(pathname) : null;
    if (runStatusMatch) {
      const runId = decodeSafeSegment(runStatusMatch[1]!);
      if (!runId) {
        sendJson(res, 403, { error: 'Run is not accessible through the Nimi remote tunnel.' });
        return;
      }
      const [runRes, catalog] = await Promise.all([
        fetchUpstreamInternal(targetPort, targetHost, options.token, `/api/runs/${encodeURIComponent(runId)}`),
        fetchPersonalProjectCatalog(),
      ]);
      if (runRes.status === 404) {
        const headers = filterUpstreamResponseHeaders(runRes.headers, true);
        headers['content-length'] = String(runRes.rawBody.byteLength);
        res.writeHead(404, headers);
        res.end(runRes.rawBody);
        return;
      }
      if (!catalog) {
        sendJson(res, 502, { error: 'OpenDesign workspace daemon unavailable.' });
        return;
      }
      if (runRes.status < 200 || runRes.status >= 300) {
        sendJson(res, runRes.status === 401 || runRes.status === 403 ? 403 : 502, {
          error: 'Run is not accessible through the Nimi remote tunnel.',
        });
        return;
      }
      const runProjectId = isPlainRecord(runRes.json) && typeof runRes.json.projectId === 'string'
        ? runRes.json.projectId
        : '';
      if (!runProjectId || !catalog.personalIds.has(runProjectId)) {
        sendJson(res, 403, { error: 'Run belongs to a project that is not accessible through the Nimi remote tunnel.' });
        return;
      }
      const headers = filterUpstreamResponseHeaders(runRes.headers, true);
      headers['content-length'] = String(runRes.rawBody.byteLength);
      res.writeHead(runRes.status, headers);
      res.end(runRes.rawBody);
      return;
    }

    const runCancelMatch = method === 'POST' ? RUN_CANCEL_ROUTE_RE.exec(pathname) : null;
    if (runCancelMatch) {
      const runId = decodeSafeSegment(runCancelMatch[1]!);
      if (!runId) {
        sendJson(res, 403, { error: 'Run is not accessible through the Nimi remote tunnel.' });
        return;
      }
      const rawBody = await readRequestBody(req, MAX_CANCEL_RUN_BODY_BYTES);
      const [runRes, catalog] = await Promise.all([
        fetchUpstreamInternal(targetPort, targetHost, options.token, `/api/runs/${encodeURIComponent(runId)}`),
        fetchPersonalProjectCatalog(),
      ]);
      if (runRes.status === 404) {
        const headers = filterUpstreamResponseHeaders(runRes.headers, true);
        headers['content-length'] = String(runRes.rawBody.byteLength);
        res.writeHead(404, headers);
        res.end(runRes.rawBody);
        return;
      }
      if (!catalog) {
        sendJson(res, 502, { error: 'OpenDesign workspace daemon unavailable.' });
        return;
      }
      const runProjectId = runRes.status >= 200 && runRes.status < 300
        && isPlainRecord(runRes.json) && typeof runRes.json.projectId === 'string'
        ? runRes.json.projectId
        : '';
      if (!runProjectId || !catalog.personalIds.has(runProjectId)) {
        sendJson(res, 403, { error: 'Run belongs to a project that is not accessible through the Nimi remote tunnel.' });
        return;
      }
      forwardToUpstream(req, res, rawBody);
      return;
    }

    sendJson(res, 403, { error: 'Route forbidden by Nimi tunnel allowlist.' });
  };

  const server: Server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleRequest(req, res).catch((error: unknown) => {
      if (error instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: error.message });
        return;
      }
      if (error instanceof InvalidJsonBodyError) {
        sendJson(res, 400, { error: error.message });
        return;
      }
      sendJson(res, 502, { error: 'OpenDesign workspace daemon unavailable.' });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo | null;
  if (!address || typeof address === 'string' || !address.port) {
    server.close();
    throw new Error('OpenDesign tunnel forwarder failed to bind loopback port.');
  }
  boundHost = `127.0.0.1:${address.port}`;

  return Object.freeze({
    baseUrl: `http://${boundHost}`,
    close: async () => {
      if (closed) return;
      closed = true;
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  });
}
