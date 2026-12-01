import http from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { lookup } from 'mime-types';

export async function startPackagedRenderer(root: string, daemon: () => URL | undefined) {
  const server = http.createServer((request, response) => {
    async function serve() {
      const url = new URL(request.url || '/', 'http://127.0.0.1');
      const address = server.address();
      if (!address || typeof address === 'string' || request.headers.host !== '127.0.0.1:' + address.port) {
        response.writeHead(403).end(); return;
      }
      if (/^\/(api|frames|artifacts)(\/|$)/.test(url.pathname)) {
        const target = daemon();
        if (!target) { response.writeHead(503).end('OpenDesign workspace is starting'); return; }
        const upstream = http.request({ host: target.hostname, port: target.port, path: url.pathname + url.search, method: request.method, headers: { ...request.headers, host: target.host } }, incoming => {
          response.writeHead(incoming.statusCode ?? 502, incoming.headers); incoming.pipe(response);
        });
        upstream.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end(); });
        response.on('close', () => upstream.destroy());
        request.pipe(upstream); return;
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405).end(); return; }
      const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      const file = path.resolve(root, relative || 'index.html');
      if (!file.startsWith(root + path.sep) || relative.includes('\\') || relative.includes('\0')) { response.writeHead(400).end(); return; }
      if (!(await stat(file)).isFile()) { response.writeHead(404).end(); return; }
      response.writeHead(200, { 'Content-Type': lookup(file) || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
      if (request.method === 'HEAD') response.end();
      else createReadStream(file).on('error', () => response.destroy()).pipe(response);
    }
    void serve().catch(() => { if (!response.headersSent) response.writeHead(404); response.end(); });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('OpenDesign renderer did not bind a loopback port');
  return { origin: 'http://127.0.0.1:' + address.port, stop: () => server.close() };
}
