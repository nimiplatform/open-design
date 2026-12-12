import { startServer, type DesktopArtifactExporter, type DesktopFrameRenderer, type DesktopPdfExporter, type DesktopSlideRenderer } from './server.js';
import { setDesktopAuthSecret } from './desktop-auth.js';
import { callDesignHost, connectDesignWorker } from './nimi-host-client.js';

if (process.env.OD_NIMI_WORKSPACE !== '1' || !process.send || !process.env.OD_API_TOKEN || !process.env.OD_DATA_DIR) {
  throw new Error('OpenDesign requires its supervised workspace host.');
}
connectDesignWorker();
process.on('message', (message: { kind: string; secret?: string }) => {
  if (message.kind === 'desktop-auth' && typeof message.secret === 'string') setDesktopAuthSecret(Buffer.from(message.secret, 'base64'));
});
const lifetime = new AbortController();
const workspace = await startServer({
  host: '127.0.0.1', port: Number(process.env.OD_PORT), returnServer: true,
  desktopPdfExporter: input => callDesignHost('export.pdf', input, lifetime.signal) as ReturnType<DesktopPdfExporter>,
  desktopArtifactExporter: input => callDesignHost('export.artifact', input, lifetime.signal) as ReturnType<DesktopArtifactExporter>,
  desktopFrameRenderer: input => callDesignHost('render.frames', input, lifetime.signal) as ReturnType<DesktopFrameRenderer>,
  desktopSlideRenderer: input => callDesignHost('render.slides', input, lifetime.signal) as ReturnType<DesktopSlideRenderer>,
});
process.once('disconnect', () => {
  lifetime.abort();
  void Promise.resolve(workspace.shutdown()).finally(() => workspace.server.close(() => process.exit(0)));
});
process.send({ kind: 'ready', url: workspace.url });
