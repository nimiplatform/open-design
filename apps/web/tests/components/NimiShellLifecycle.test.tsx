// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NimiAppScope, NimiAppSessionSnapshot } from '@nimiplatform/app-shell';
import {
  NIMI_REVOCATION_REASON_CODES,
  createInitialNimiViewLifecycleState,
  reduceNimiRevoked,
  reduceNimiScopeChange,
  reduceNimiSnapshot,
  resolveStableViewKey,
} from '../../nimi/shell-lifecycle';

const mockShell = Object.assign(new EventTarget(), {
  snapshot: null as NimiAppSessionSnapshot | null,
});

vi.mock('@nimiplatform/app-shell', () => ({
  getNimiShell: () => mockShell,
  waitForNimiShell: async () => mockShell,
}));

const waitForDesktopWorkspaceReady = vi.fn(async () => true);
vi.mock('../../../../nimi-desktop/shell-bootstrap', () => ({
  initDesktopNimiShell: vi.fn(),
  waitForDesktopWorkspaceReady: () => waitForDesktopWorkspaceReady(),
}));

import { DesktopSession } from '../../nimi/desktop-session';

function makeScope(viewKey: string): NimiAppScope {
  return {
    client: {} as NimiAppScope['client'],
    features: {} as NimiAppScope['features'],
    signal: new AbortController().signal,
    viewKey,
  };
}

function makeSnapshot(overrides: Partial<NimiAppSessionSnapshot> = {}): NimiAppSessionSnapshot {
  const scope = makeScope('connection-1');
  return {
    identity: {
      status: 'signed-in',
      user: { displayName: 'Designer', accountId: 'acct-1' },
      viewKey: 'identity-1',
      signal: new AbortController().signal,
    },
    runtime: { status: 'connected', scope, displayName: 'Studio PC' },
    busy: 'none',
    issue: null,
    pendingRevocation: false,
    webView: { viewKey: 'web-1-1', scope },
    ...overrides,
  };
}

beforeEach(() => {
  mockShell.snapshot = makeSnapshot({ webView: null });
  waitForDesktopWorkspaceReady.mockReset();
  waitForDesktopWorkspaceReady.mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
});

describe('Nimi shell lifecycle reducer (@nimiplatform/app-shell@0.27.0)', () => {
  it('resolves unified stable viewKey without mixing webView, connection, or identity keys', () => {
    const webSnap = makeSnapshot();
    expect(resolveStableViewKey(webSnap, { viewKey: 'web-1-1', scope: makeScope('connection-2') })).toBe('web-1-1');
    expect(resolveStableViewKey(webSnap)).toBe('web-1-1');

    const desktopSnap = makeSnapshot({ webView: null });
    expect(resolveStableViewKey(desktopSnap, { viewKey: 'connection-1', scope: makeScope('connection-1') })).toBe('connection-1');
    expect(resolveStableViewKey(desktopSnap)).toBe('connection-1');

    const disconnectedDesktop = makeSnapshot({
      webView: null,
      runtime: { status: 'disconnected' },
    });
    expect(resolveStableViewKey(disconnectedDesktop)).toBeNull();
  });

  it.each([...NIMI_REVOCATION_REASON_CODES])(
    'latches revocation first on %s and ignores same-tick/subsequent disconnected signed-in state',
    (reasonCode) => {
      const initial = createInitialNimiViewLifecycleState(makeSnapshot());
      expect(initial.viewKey).toBe('web-1-1');
      expect(initial.revocationLocked).toBe(false);

      const revoked = reduceNimiSnapshot(
        initial,
        makeSnapshot({
          runtime: { status: 'disconnected' },
          issue: { area: 'runtime', message: 'Revoked', reasonCode },
        }),
      );
      expect(revoked).toMatchObject({
        viewKey: null,
        connected: false,
        hadPrivateSession: false,
        revocationLocked: true,
      });

      // Even if a follow-up state-change clears issue while still signed-in & disconnected,
      // the revocation latch holds until explicit sign-out or clean re-auth/reconnect.
      const followUp = reduceNimiSnapshot(
        revoked,
        makeSnapshot({
          runtime: { status: 'disconnected' },
          issue: null,
        }),
      );
      expect(followUp).toMatchObject({
        viewKey: null,
        connected: false,
        revocationLocked: true,
      });
    },
  );

  it('checks pendingRevocation before explicit signed-out reason', () => {
    const initial = createInitialNimiViewLifecycleState(makeSnapshot());
    const pending = reduceNimiSnapshot(
      initial,
      makeSnapshot({
        identity: { status: 'signed-out' },
        runtime: { status: 'disconnected', reason: 'signed-out' },
        pendingRevocation: true,
        webView: null,
      }),
    );
    expect(pending).toMatchObject({
      viewKey: null,
      connected: false,
      hadPrivateSession: false,
      revocationLocked: true,
    });
  });

  it('handles state-change-only explicit signed-out after manual-disconnect and after revocation', () => {
    const initial = createInitialNimiViewLifecycleState(makeSnapshot());

    // Manual disconnect retires view but retains hadPrivateSession for unexpected-sign-out detection.
    const manual = reduceNimiScopeChange(
      initial,
      makeSnapshot({
        runtime: { status: 'disconnected', reason: 'manual-disconnect' },
        webView: null,
      }),
      { scope: null, viewKey: null, retained: false, reason: 'manual-disconnect' },
    );
    expect(manual).toMatchObject({
      viewKey: null,
      connected: false,
      hadPrivateSession: true,
      revocationLocked: false,
    });

    // Unexpected sign-out (no runtime.reason: 'signed-out') via state-change-only latches revocation.
    const unexpected = reduceNimiSnapshot(
      manual,
      makeSnapshot({
        identity: { status: 'signed-out' },
        runtime: { status: 'disconnected' },
        webView: null,
      }),
    );
    expect(unexpected).toMatchObject({
      viewKey: null,
      connected: false,
      hadPrivateSession: false,
      revocationLocked: true,
    });

    // Explicit signed-out via state-change-only clears the revocation latch and private state.
    const explicitAfterRevoke = reduceNimiSnapshot(
      unexpected,
      makeSnapshot({
        identity: { status: 'signed-out' },
        runtime: { status: 'disconnected', reason: 'signed-out' },
        pendingRevocation: false,
        issue: null,
        webView: null,
      }),
    );
    expect(explicitAfterRevoke).toMatchObject({
      viewKey: null,
      connected: false,
      hadPrivateSession: false,
      revocationLocked: false,
      lastIdentityStatus: 'signed-out',
    });

    // Explicit signed-out directly after manual-disconnect via state-change-only also clears private state cleanly.
    const explicitAfterManual = reduceNimiSnapshot(
      manual,
      makeSnapshot({
        identity: { status: 'signed-out' },
        runtime: { status: 'disconnected', reason: 'signed-out' },
        webView: null,
      }),
    );
    expect(explicitAfterManual).toMatchObject({
      viewKey: null,
      connected: false,
      hadPrivateSession: false,
      revocationLocked: false,
    });

    // Revocation event followed by explicit signed-out clears latch too.
    const viaRevokeEvent = reduceNimiRevoked(initial, makeSnapshot());
    expect(viaRevokeEvent.revocationLocked).toBe(true);
    const cleared = reduceNimiSnapshot(
      viaRevokeEvent,
      makeSnapshot({
        identity: { status: 'signed-out' },
        runtime: { status: 'disconnected', reason: 'signed-out' },
        webView: null,
      }),
    );
    expect(cleared.revocationLocked).toBe(false);
  });
});

describe('DesktopSession unified lifecycle', () => {
  it('stays mounted across same-tick scope-change and state-change with webView === null and tears down on revocation', async () => {
    const mounts = vi.fn();
    function Probe() {
      useEffect(() => {
        mounts();
      }, []);
      return <div>Desktop Workspace Ready</div>;
    }

    const scope1 = makeScope('connection-1');
    mockShell.snapshot = makeSnapshot({
      webView: null,
      runtime: { status: 'connected', scope: scope1 },
    });

    render(
      <DesktopSession>
        <Probe />
      </DesktopSession>,
    );

    await screen.findByText('Desktop Workspace Ready');
    expect(mounts).toHaveBeenCalledTimes(1);

    // Same-tick scope-change + state-change on Desktop (webView === null) must resolve identical viewKey.
    act(() => {
      document.dispatchEvent(new CustomEvent('nimi:scope-change', {
        detail: { scope: scope1, viewKey: 'connection-1', retained: false, reason: 'connected' },
      }));
      document.dispatchEvent(new CustomEvent('nimi:state-change', {
        detail: { snapshot: mockShell.snapshot },
      }));
    });
    expect(mounts).toHaveBeenCalledTimes(1);

    // Revocation tears down immediately and stays torn down across follow-up disconnected state-change.
    mockShell.snapshot = makeSnapshot({
      webView: null,
      runtime: { status: 'disconnected' },
      issue: { area: 'runtime', message: 'Paused', reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED' },
    });
    act(() => {
      document.dispatchEvent(new CustomEvent('nimi:state-change', {
        detail: { snapshot: mockShell.snapshot },
      }));
    });
    expect(screen.queryByText('Desktop Workspace Ready')).toBeNull();

    // State-change-only explicit signed-out clears latch; fresh sign-in & connect remounts cleanly.
    mockShell.snapshot = makeSnapshot({
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      webView: null,
      issue: null,
      pendingRevocation: false,
    });
    act(() => {
      document.dispatchEvent(new CustomEvent('nimi:state-change', {
        detail: { snapshot: mockShell.snapshot },
      }));
    });
    expect(screen.queryByText('Desktop Workspace Ready')).toBeNull();

    const scope2 = makeScope('connection-2');
    mockShell.snapshot = makeSnapshot({
      webView: null,
      runtime: { status: 'connected', scope: scope2 },
      issue: null,
      pendingRevocation: false,
    });
    act(() => {
      document.dispatchEvent(new CustomEvent('nimi:scope-change', {
        detail: { scope: scope2, viewKey: 'connection-2', retained: false, reason: 'connected' },
      }));
      document.dispatchEvent(new CustomEvent('nimi:state-change', {
        detail: { snapshot: mockShell.snapshot },
      }));
    });
    await waitFor(() => expect(screen.getByText('Desktop Workspace Ready')).toBeTruthy());
    expect(mounts).toHaveBeenCalledTimes(2);
  });
});
