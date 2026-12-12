import path from 'node:path';
import appMetadata from '../../../package.json' with { type: 'json' };
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, ipcMain, Menu, protocol, session, webContents } from 'electron';
import { configureNimiElectronAppHostProfile } from '@nimiplatform/kit/shell/electron/host-profile';
import type { NimiElectronLocalAppTunnelProxy } from '@nimiplatform/kit/shell/electron/main';

import type { OpenDesignWorkspace as Workspace } from './nimi-workspace.js';
import type { OpenDesignTunnelForwarder } from './nimi-tunnel.js';

declare const __NIMI_ELECTRON_PRODUCTION__: boolean;

// Bind user data, session data and temp to the Host profile Nimi Desktop
// prepared under the selected data root, before any session or window and
// before the rest of Kit loads: a module that failed to load first would
// leave Electron on its default paths in the OS user's profile.
try {
  configureNimiElectronAppHostProfile(app);
} catch (error) {
  process.stderr.write(`[nimi-app-host-profile] ${error instanceof Error ? error.message : String(error)}\n`);
  app.exit(78);
  throw error;
}

function reportStartupError(error: unknown) {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  process.stderr.write('[OpenDesign startup] ' + message + '\n');
  if (!__NIMI_ELECTRON_PRODUCTION__) writeFileSync(path.join(process.cwd(), '.nimi/local/host-startup-error.log'), message);
}
process.on('uncaughtExceptionMonitor', reportStartupError);

const {
  createNimiElectronAppChromeHost,
  isAllowedElectronRendererUrl,
  NIMI_ELECTRON_APP_ASSET_PROTOCOL_REGISTRATION,
  registerNimiElectronAppBridge,
} = await import('@nimiplatform/kit/shell/electron/main');

const { OpenDesignWorkspace } = await import('./nimi-workspace.js');
const { createOpenDesignTunnelForwarder, OPEN_DESIGN_TUNNEL_ROUTES } = await import('./nimi-tunnel.js');
const { createDesktopRuntime } = await import('@open-design/desktop/main').catch(error => { reportStartupError(error); throw error; });
const { OD_PROTOCOL_REGISTRATION, registerOdProtocol } = await import('./protocol.js');
let desktop: Awaited<ReturnType<typeof createDesktopRuntime>> | undefined;

const APP_ID = 'io.github.nimiplatform.open-design';
const NATIVE_BUNDLE_IDENTIFIER = 'ai.nimi.apps.io.github.nimiplatform.open-design';
const IS_PRODUCTION_BUNDLE = typeof __NIMI_ELECTRON_PRODUCTION__ !== 'undefined'
  && __NIMI_ELECTRON_PRODUCTION__;
const currentDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(currentDir, '..');
const appIconPath = path.join(currentDir, process.platform === 'win32' ? 'app-icon.ico' : process.platform === 'darwin' ? 'app-icon-macos.png' : 'app-icon.png');
if (IS_PRODUCTION_BUNDLE && !existsSync(appIconPath)) throw new Error('Packaged App icon is missing.');
const windowIcon = existsSync(appIconPath) ? appIconPath : undefined;
const preloadPath = path.join(currentDir, 'preload.cjs');
let workspace: Workspace | undefined;
let tunnelForwarder: OpenDesignTunnelForwarder | undefined;
let tunnelProxy: NimiElectronLocalAppTunnelProxy | undefined;
const desktopAuth = randomBytes(32);
const developmentRendererUrl = readDevelopmentRendererUrl();
const packaged = IS_PRODUCTION_BUNDLE
  ? await (await import('./nimi-renderer-server.js')).startPackagedRenderer(path.join(appRoot, 'dist'), () => workspace?.apiUrl)
  : undefined;
const rendererUrl = packaged?.origin || developmentRendererUrl;
if (!rendererUrl) throw new Error('OpenDesign must be started by Nimi Home.');
const allowedRendererUrls = [rendererUrl];
let resettingRenderer = false;
let quitting = false;
let quitCleanupStarted = false;
let cleanupBeforeQuit: (() => Promise<void>) | undefined;

app.setName('OpenDesign');
if (process.platform === 'win32') {
  app.setAppUserModelId(IS_PRODUCTION_BUNDLE ? NATIVE_BUNDLE_IDENTIFIER : `ai.nimi.dev.apps.${APP_ID}`);
}
const chromeHost = createNimiElectronAppChromeHost({
  metadata: { name: 'OpenDesign', version: appMetadata.version },
  allowedRendererUrls,
  titleBarStyle: 'native',
  app,
  menu: { buildFromTemplate: template => Menu.buildFromTemplate(template as Electron.MenuItemConstructorOptions[]), setApplicationMenu: menu => Menu.setApplicationMenu(menu as Electron.Menu | null) },
});
protocol.registerSchemesAsPrivileged([OD_PROTOCOL_REGISTRATION, NIMI_ELECTRON_APP_ASSET_PROTOCOL_REGISTRATION]);

void app.whenReady().then(async () => {
  if (process.platform === 'darwin' && !IS_PRODUCTION_BUNDLE && windowIcon) app.dock?.setIcon(windowIcon);
  registerOdProtocol(() => rendererUrl);
  let startup: Promise<void> | undefined;
  let tunnelGeneration = 0;
  const stopTunnel = async () => {
    tunnelGeneration += 1;
    const activeProxy = tunnelProxy;
    const activeForwarder = tunnelForwarder;
    tunnelProxy = undefined;
    tunnelForwarder = undefined;
    await Promise.allSettled([
      activeProxy ? activeProxy.close() : Promise.resolve(),
      activeForwarder ? activeForwarder.close() : Promise.resolve(),
    ]);
  };
  const stopWorkspace = () => {
    const active = workspace;
    workspace = undefined;
    startup = undefined;
    active?.stop();
    return stopTunnel();
  };
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = details.requestHeaders;
    const frame = details.frame;
    if (workspace?.apiUrl && frame && !frame.parent && isAllowedElectronRendererUrl(frame.url, allowedRendererUrls)) {
      const request = new URL(details.url);
      if (request.origin === rendererUrl && request.pathname.startsWith('/api/')) {
        headers['X-Open-Design-Workspace'] = 'Bearer ' + workspace.token;
      }
    }
    callback({ requestHeaders: headers });
  });
  const bridge = registerNimiElectronAppBridge({
    chromeHost,
    appId: APP_ID,
    allowedRendererUrls,
    assetMediaPlatform: { protocol, webRequest: session.defaultSession.webRequest, webContents },
    ipcMain,
    appCommandHandlers: {
      'open-design.workspace.ready': async ({ payload }) => {
        if (Object.keys(payload).length || !startup) throw new Error('OpenDesign workspace unavailable');
        await startup;
        if (!workspace?.apiUrl) throw new Error('OpenDesign workspace stopped');
        return true;
      },
    },
    onSessionReady(services) {
      if (workspace) return;
      const active = new OpenDesignWorkspace(() => desktop, desktopAuth);
      workspace = active;
      active.signal.addEventListener('abort', () => {
        if (workspace === active) void stopWorkspace();
      }, { once: true });
      const generation = ++tunnelGeneration;
      startup = active.start(
        services,
        IS_PRODUCTION_BUNDLE ? path.join(process.resourcesPath, 'workspace') : appRoot,
        path.join(app.getPath('appData'), 'OpenDesign Nimi'),
        rendererUrl,
        IS_PRODUCTION_BUNDLE,
      ).then(async () => {
        if (workspace !== active || generation !== tunnelGeneration || !active.apiUrl) return;
        let forwarder: OpenDesignTunnelForwarder | undefined;
        try {
          forwarder = await createOpenDesignTunnelForwarder({
            targetOrigin: active.apiUrl.origin,
            token: active.token,
            routes: OPEN_DESIGN_TUNNEL_ROUTES,
          });
          if (workspace !== active || generation !== tunnelGeneration) {
            await forwarder.close();
            return;
          }
          tunnelForwarder = forwarder;
          const activeForwarder = forwarder;
          const proxy = await bridge.startLocalAppTunnel({
            baseUrl: activeForwarder.baseUrl,
            routes: OPEN_DESIGN_TUNNEL_ROUTES,
            locationPolicy: 'strip',
            onClosed: () => {
              if (tunnelForwarder === activeForwarder) tunnelForwarder = undefined;
              if (tunnelProxy === proxy) tunnelProxy = undefined;
              void activeForwarder.close().catch(() => undefined);
            },
          });
          if (workspace !== active || generation !== tunnelGeneration) {
            await proxy.close();
            if (tunnelForwarder === forwarder) tunnelForwarder = undefined;
            await forwarder.close();
            return;
          }
          tunnelProxy = proxy;
        } catch (error) {
          if (forwarder) {
            if (tunnelForwarder === forwarder) tunnelForwarder = undefined;
            await forwarder.close().catch(() => undefined);
          }
          console.warn('[OpenDesign tunnel]', error instanceof Error ? error.message : String(error));
        }
      });
      void startup.catch(error => {
        if (workspace === active) {
          void stopWorkspace();
          console.error('[OpenDesign workspace]', error instanceof Error ? error.message : String(error));
        }
      });
    },
    onSessionInvalidated() { void stopWorkspace(); resetAccountScopedRenderer(); },
  });
  cleanupBeforeQuit = async () => {
    bridge.unregister();
    await stopWorkspace();
  };
  await createMainWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createMainWindow();
  });
}).catch(error => { reportStartupError(error); app.exit(1); });

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !resettingRenderer && BrowserWindow.getAllWindows().length === 0) app.quit();
});
app.on('before-quit', (event) => {
  if (quitting) return;
  event.preventDefault();
  if (quitCleanupStarted) return;
  quitCleanupStarted = true;
  void Promise.resolve()
    .then(async () => {
      if (cleanupBeforeQuit) await cleanupBeforeQuit();
      if (packaged) packaged.stop();
    })
    .catch((error: unknown) => {
      process.stderr.write(`[OpenDesign quit] ${error instanceof Error ? error.message : String(error)}\n`);
    })
    .finally(() => {
      quitting = true;
      app.quit();
    });
});

// A revoked/account-changed scope must not leave renderer timers or queued
// promises alive to use the rebound Host. This does not run on normal renewal.
function resetAccountScopedRenderer(): void {
  const windows = BrowserWindow.getAllWindows();
  if (quitting || quitCleanupStarted || windows.length === 0) return;
  resettingRenderer = true;
  try {
    const closing = desktop?.close();
    desktop = undefined;
    for (const window of windows) if (!window.isDestroyed()) window.destroy();
    void Promise.resolve(closing).then(createMainWindow).catch((error: unknown) => {
      process.stderr.write(`[nimi-app-session-reset] ${error instanceof Error ? error.message : String(error)}\n`);
    });
  } finally { resettingRenderer = false; }
}

async function createMainWindow(): Promise<void> {
  desktop = await createDesktopRuntime({
    discoverUrl: async () => rendererUrl,
    discoverDaemonUrl: async () => workspace?.apiUrl?.origin ?? null,
    preloadPath, windowTitle: 'OpenDesign', desktopAuthSecret: desktopAuth,
    registerDesktopAuthWithDaemon: async () => Boolean(workspace?.apiUrl),
    workspaceFetch: async (input, init) => {
      const target = new URL(input instanceof Request ? input.url : String(input));
      if (!workspace?.apiUrl || target.origin !== workspace.apiUrl.origin) throw new Error('Workspace unavailable');
      const headers = new Headers(init?.headers);
      headers.set('X-Open-Design-Workspace', 'Bearer ' + workspace.token);
      return fetch(input, { ...init, headers, redirect: 'error' });
    },
    bindMainWindow: window => chromeHost.bindWindow(window),
    requestQuit: () => app.quit(),
  });
}

function readDevelopmentRendererUrl(): string {
  const flag = '--nimi-dev-renderer-url';
  const prefix = '--nimi-dev-renderer-url=';
  const hasDevelopmentRendererArgument = process.argv.some((value) => value === flag || value.startsWith(prefix));
  if (IS_PRODUCTION_BUNDLE && hasDevelopmentRendererArgument) {
    throw new Error('The production Electron bundle rejects --nimi-dev-renderer-url.');
  }
  if (process.argv.includes(flag)) throw new Error('Nimi development renderer URL is missing.');
  const values = process.argv.filter((value) => value.startsWith(prefix));
  if (values.length === 0) return '';
  if (values.length !== 1) throw new Error('Nimi development renderer URL must be singular.');
  const selected = values[0];
  if (!selected) throw new Error('Nimi development renderer URL is missing.');
  const raw = selected.slice(prefix.length);
  const parsed = new URL(raw);
  if (
    parsed.protocol !== 'http:'
    || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname.toLowerCase())
    || !parsed.port
    || parsed.username
    || parsed.password
    || (parsed.pathname !== '/' && parsed.pathname !== '')
    || parsed.search
    || parsed.hash
  ) {
    throw new Error('Nimi development renderer URL must be exact loopback.');
  }
  return parsed.origin;
}
