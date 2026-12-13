import {
  ensureNimiShellMounted,
  getNimiShell,
  invokeShell,
  type NimiShellBootstrap,
} from '@nimiplatform/app-shell/runtime';

function readDesktopShellBootstrap(): NimiShellBootstrap | undefined {
  if (typeof __NIMI_APP_SHELL_BOOTSTRAP__ !== 'undefined') {
    return __NIMI_APP_SHELL_BOOTSTRAP__;
  }
  const fromEnv = typeof process !== 'undefined'
    ? process.env?.NEXT_PUBLIC_NIMI_SHELL_BOOTSTRAP
    : undefined;
  if (fromEnv) {
    try {
      return JSON.parse(fromEnv) as NimiShellBootstrap;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

let shellInitialized = false;

export function initDesktopNimiShell(): void {
  if (typeof document === 'undefined') return;
  if (!shellInitialized) document.documentElement.dataset.nimiScheme = 'light';
  const bootstrap = readDesktopShellBootstrap();
  if (!document.getElementById('nimi-shell-bootstrap') && bootstrap) {
    const script = document.createElement('script');
    script.id = 'nimi-shell-bootstrap';
    script.type = 'application/json';
    script.textContent = JSON.stringify(bootstrap);
    (document.head ?? document.documentElement).appendChild(script);
  }
  ensureNimiShellMounted(document);
  if (!shellInitialized && typeof window !== 'undefined') {
    shellInitialized = true;
    window.addEventListener('pagehide', () => getNimiShell()?.session?.dispose(), { once: true });
  }
}

export function waitForDesktopWorkspaceReady(): Promise<unknown> {
  return invokeShell('open-design.workspace.ready');
}
