import type {
  NimiAppScope,
  NimiAppSessionSnapshot,
  NimiScopeChangeReason,
} from '@nimiplatform/app-shell';

/**
 * Complete set of `@nimiplatform/app-shell@0.27.0` revocation / pause reason codes.
 */
export const NIMI_REVOCATION_REASON_CODES: ReadonlySet<string> = new Set([
  'RUNTIME_CLIENT_SOURCE_PAUSED',
  'RUNTIME_CLIENT_NOT_ADMITTED',
  'SOURCE_NOT_ALLOWED',
  'RUNTIME_CLIENT_CONTEXT_INVALID',
  'PRIMARY_RUNTIME_BINDING_CHANGED',
  'RUNTIME_CLIENT_SOURCE_CHANGED',
]);

export function isNimiRevocationReasonCode(reasonCode: string | null | undefined): boolean {
  return typeof reasonCode === 'string' && NIMI_REVOCATION_REASON_CODES.has(reasonCode);
}

export interface NimiScopeChangeEventDetail {
  readonly scope: NimiAppScope | null;
  readonly viewKey: string | null;
  readonly retained: boolean;
  readonly reason: NimiScopeChangeReason;
}

/**
 * Unified view-key resolver across Web (`webView.viewKey`) and Desktop (`webView === null`).
 * Never compares `scope.viewKey` (`connection-*`) against `webView.viewKey` (`web-*-*`)
 * or `identity.viewKey` (`identity-*`), and stays consistent across `nimi:scope-change`
 * and same-tick `nimi:state-change`.
 */
export function resolveStableViewKey(
  snapshot: NimiAppSessionSnapshot | null | undefined,
  detail?: {
    readonly viewKey?: string | null;
    readonly scope?: NimiAppScope | null;
  } | null,
): string | null {
  const scope =
    detail?.scope
    ?? (snapshot?.runtime.status === 'connected'
      ? snapshot.runtime.scope
      : snapshot?.webView?.scope ?? null);
  return detail?.viewKey ?? snapshot?.webView?.viewKey ?? scope?.viewKey ?? null;
}

export interface NimiViewLifecycleState {
  readonly viewKey: string | null;
  readonly connected: boolean;
  readonly hadPrivateSession: boolean;
  readonly revocationLocked: boolean;
  readonly lastIdentityStatus: NimiAppSessionSnapshot['identity']['status'] | null;
}

const EMPTY_STATE: NimiViewLifecycleState = Object.freeze({
  viewKey: null,
  connected: false,
  hadPrivateSession: false,
  revocationLocked: false,
  lastIdentityStatus: null,
});

function hasRevocationSignal(snapshot: NimiAppSessionSnapshot | null | undefined): boolean {
  return Boolean(snapshot?.pendingRevocation) || isNimiRevocationReasonCode(snapshot?.issue?.reasonCode);
}

function getRuntimeReason(
  snapshot: NimiAppSessionSnapshot | null | undefined,
): 'manual-disconnect' | 'signed-out' | undefined {
  if (!snapshot) return undefined;
  return snapshot.runtime.status === 'disconnected' || snapshot.runtime.status === 'unavailable'
    ? snapshot.runtime.reason
    : undefined;
}

export function createInitialNimiViewLifecycleState(
  snapshot: NimiAppSessionSnapshot | null | undefined,
): NimiViewLifecycleState {
  return reduceNimiSnapshot(EMPTY_STATE, snapshot);
}

export function reduceNimiRevoked(
  prev: NimiViewLifecycleState,
  snapshot?: NimiAppSessionSnapshot | null,
): NimiViewLifecycleState {
  return {
    viewKey: null,
    connected: false,
    hadPrivateSession: false,
    revocationLocked: true,
    lastIdentityStatus: snapshot?.identity.status ?? prev.lastIdentityStatus,
  };
}

export function reduceNimiSnapshot(
  prev: NimiViewLifecycleState,
  snapshot: NimiAppSessionSnapshot | null | undefined,
): NimiViewLifecycleState {
  if (!snapshot) {
    return {
      ...prev,
      viewKey: null,
      connected: false,
    };
  }

  const identityStatus = snapshot.identity.status;
  const runtimeStatus = snapshot.runtime.status;
  const runtimeReason = getRuntimeReason(snapshot);

  // 1. Check pendingRevocation and all 6 app-shell revocation reason codes FIRST.
  if (hasRevocationSignal(snapshot)) {
    return {
      viewKey: null,
      connected: false,
      hadPrivateSession: false,
      revocationLocked: true,
      lastIdentityStatus: identityStatus,
    };
  }

  // 2. Explicit sign-out (including state-change-only after manual-disconnect or revoked)
  //    clears both the revocation latch and private session state.
  if (runtimeReason === 'signed-out') {
    return {
      viewKey: null,
      connected: false,
      hadPrivateSession: false,
      revocationLocked: false,
      lastIdentityStatus: 'signed-out',
    };
  }

  // 3. Unexpected sign-out after a private session latches revocation;
  //    a cold signed-out state stays unlocked with no private state.
  if (identityStatus === 'signed-out') {
    return {
      viewKey: null,
      connected: false,
      hadPrivateSession: false,
      revocationLocked: prev.hadPrivateSession || prev.revocationLocked,
      lastIdentityStatus: 'signed-out',
    };
  }

  if (identityStatus !== 'signed-in') {
    return {
      viewKey: null,
      connected: false,
      hadPrivateSession: prev.hadPrivateSession,
      revocationLocked: prev.revocationLocked,
      lastIdentityStatus: identityStatus,
    };
  }

  const connected = runtimeStatus === 'connected';
  const reSignedIn = prev.lastIdentityStatus !== null && prev.lastIdentityStatus !== 'signed-in';
  const revocationLocked = prev.revocationLocked && !connected && !reSignedIn;

  if (revocationLocked) {
    return {
      viewKey: null,
      connected: false,
      hadPrivateSession: false,
      revocationLocked: true,
      lastIdentityStatus: 'signed-in',
    };
  }

  if (runtimeReason === 'manual-disconnect' || runtimeStatus === 'unavailable') {
    return {
      viewKey: null,
      connected: false,
      hadPrivateSession: prev.hadPrivateSession,
      revocationLocked: false,
      lastIdentityStatus: 'signed-in',
    };
  }

  const stableViewKey = resolveStableViewKey(snapshot);
  return {
    viewKey: stableViewKey,
    connected,
    hadPrivateSession: prev.hadPrivateSession || connected || stableViewKey !== null,
    revocationLocked: false,
    lastIdentityStatus: 'signed-in',
  };
}

export function reduceNimiScopeChange(
  prev: NimiViewLifecycleState,
  snapshot: NimiAppSessionSnapshot | null | undefined,
  detail: NimiScopeChangeEventDetail | null | undefined,
): NimiViewLifecycleState {
  if (!detail) {
    return reduceNimiSnapshot(prev, snapshot);
  }

  const identityStatus = snapshot?.identity.status ?? prev.lastIdentityStatus;
  const runtimeReason = getRuntimeReason(snapshot);

  // 1. Check revocation first (event reason, pendingRevocation, and all 6 reason codes).
  if (detail.reason === 'revoked' || hasRevocationSignal(snapshot)) {
    return {
      viewKey: null,
      connected: false,
      hadPrivateSession: false,
      revocationLocked: true,
      lastIdentityStatus: identityStatus,
    };
  }

  // 2. Explicit sign-out clears revocation latch and private state.
  if (detail.reason === 'signed-out' || runtimeReason === 'signed-out') {
    return {
      viewKey: null,
      connected: false,
      hadPrivateSession: false,
      revocationLocked: false,
      lastIdentityStatus: 'signed-out',
    };
  }

  // 3. Manual disconnect retires the active view without clearing hadPrivateSession,
  //    so a subsequent unexpected sign-out still latches revocation.
  if (detail.reason === 'manual-disconnect') {
    return {
      viewKey: null,
      connected: false,
      hadPrivateSession: prev.hadPrivateSession,
      revocationLocked: prev.revocationLocked,
      lastIdentityStatus: identityStatus,
    };
  }

  if (detail.reason === 'connected') {
    if (snapshot && snapshot.identity.status !== 'signed-in') {
      return reduceNimiSnapshot(prev, snapshot);
    }
    const stableViewKey = resolveStableViewKey(snapshot, detail);
    return {
      viewKey: stableViewKey,
      connected: true,
      hadPrivateSession: true,
      revocationLocked: false,
      lastIdentityStatus: 'signed-in',
    };
  }

  // transient-disconnect or session-changed: keep view only when explicitly retained and not locked.
  if (prev.revocationLocked || !detail.retained) {
    return {
      viewKey: null,
      connected: false,
      hadPrivateSession: prev.hadPrivateSession,
      revocationLocked: prev.revocationLocked,
      lastIdentityStatus: identityStatus,
    };
  }

  const stableViewKey = resolveStableViewKey(snapshot, detail);
  return {
    viewKey: stableViewKey,
    connected: false,
    hadPrivateSession: prev.hadPrivateSession || stableViewKey !== null,
    revocationLocked: false,
    lastIdentityStatus: identityStatus,
  };
}
