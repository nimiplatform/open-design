import {
  ensureNimiShellMounted,
  getNimiShell,
  invokeShell,
  type NimiShellBootstrap,
} from '@nimiplatform/app-shell/runtime';

export const DESKTOP_SHELL_BOOTSTRAP: NimiShellBootstrap = {
  appId: 'io.github.nimiplatform.open-design',
  displayName: 'OpenDesign',
  surfaceTone: 'auto',
  accessMode: 'auth-required',
  carrier: 'native',
  aiSlots: [
    {
      slotId: 'main',
      capabilityContract: 'text.generate',
      label: 'Design Model',
      description: 'Plan and edit design projects, slides, and interactive prototypes.',
      required: true,
    },
    {
      slotId: 'image',
      capabilityContract: 'image.generate',
      label: 'Image Model',
      description: 'Generate illustrations and visual assets inside a project.',
    },
    {
      slotId: 'video',
      capabilityContract: 'video.generate',
      label: 'Video Model',
      description: 'Generate short motion clips from prompts or reference frames.',
    },
    {
      slotId: 'speech',
      capabilityContract: 'audio.synthesize',
      label: 'Speech Model',
      description: 'Generate spoken narration with preset voices.',
    },
    {
      slotId: 'sfx',
      capabilityContract: 'audio.sound_effect.generate',
      label: 'Sound Effects Model',
      description: 'Generate sound effects for prototypes and presentations.',
    },
    {
      slotId: 'music',
      capabilityContract: 'music.generate',
      label: 'Music Model',
      description: 'Compose background tracks for project media.',
    },
  ],
};

let shellInitialized = false;

export function initDesktopNimiShell(): void {
  if (typeof document === 'undefined') return;
  if (!document.getElementById('nimi-shell-bootstrap')) {
    const script = document.createElement('script');
    script.id = 'nimi-shell-bootstrap';
    script.type = 'application/json';
    script.textContent = JSON.stringify(DESKTOP_SHELL_BOOTSTRAP);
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
