import type { NimiAppScope } from '@nimiplatform/kit/core/app-session';
import { DESIGN_OPERATIONS, OPEN_DESIGN_INTEGRATION } from '@open-design/contracts';

export async function findWorkspaces(scope: NimiAppScope) {
  const rows = await scope.client.integration.listCatalog();
  scope.signal.throwIfAborted();
  return rows.filter(row => row.available && row.integrationId === OPEN_DESIGN_INTEGRATION && row.permittedOperations.includes(DESIGN_OPERATIONS.projects));
}

export async function invokeDesign<T>(scope: NimiAppScope, target: string, operation: string, input: object, signal: AbortSignal): Promise<T> {
  const api = scope.client.integration;
  signal.throwIfAborted();
  let call = await api.invoke({ targetRef: target, operation, inputJson: JSON.stringify(input) });
  while (call.status === 'accepted') {
    signal.throwIfAborted();
    await new Promise<void>(resolve => setTimeout(resolve, 200));
    signal.throwIfAborted();
    call = await api.getCall({ callId: call.callId });
  }
  signal.throwIfAborted();
  if (call.status !== 'completed') throw new Error(call.errorCode || call.status);
  return JSON.parse(call.resultJson) as T;
}
