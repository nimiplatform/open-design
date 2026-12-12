import type { NimiLocalAppScenarioExecuteResult } from '@nimiplatform/sdk/app';
import { randomUUID } from 'node:crypto';

type Reply = { id: string; kind: 'reply'; value?: unknown; error?: string };
const pending = new Map<string, (reply: Reply) => void>();
const disconnected = 'OpenDesign is disconnected from Nimi.';
let sendToHost: typeof process.send;

// Only the supervised worker binds its parent as the design host.
export function connectDesignWorker() {
  sendToHost = process.send?.bind(process);
  const receive = (message: Reply) => {
    if (message?.kind === 'reply') pending.get(message.id)?.(message);
  };
  process.on('message', receive);
  process.once('disconnect', () => {
    sendToHost = undefined;
    process.off('message', receive);
    for (const [id, finish] of pending) finish({ kind: 'reply', id, error: disconnected });
  });
}

export function callDesignHost(operation: 'design.turn' | 'media.generate' | 'voice.options' | 'export.pdf' | 'export.artifact' | 'render.frames' | 'render.slides', input: unknown, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  const send = sendToHost;
  if (!send || !process.connected) throw new Error(disconnected);
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const finish = (reply: Reply) => {
      pending.delete(id);
      signal.removeEventListener('abort', abort);
      if (reply.error) reject(new Error(reply.error));
      else resolve(reply.value);
    };
    const abort = () => {
      if (process.connected) send({ kind: 'cancel', id });
      finish({ kind: 'reply', id, error: 'Design task canceled' });
    };
    pending.set(id, finish);
    signal.addEventListener('abort', abort, { once: true });
    send({ kind: 'request', id, operation, input }, error => {
      if (error) finish({ kind: 'reply', id, error: error.message });
    });
  });
}

export async function generateWorkspaceText(system: string, user: string, signal: AbortSignal, maxTokens?: number) {
  const result = await callDesignHost('design.turn', { ...(maxTokens ? { maxTokens } : {}), messages: [{ role: 'system', text: system }, { role: 'user', text: user }] }, signal) as NimiLocalAppScenarioExecuteResult;
  signal.throwIfAborted();
  if (result.output.type !== 'text-generate' || result.output.finishReason !== 'stop') throw new Error('Nimi text generation did not finish.');
  const text = result.output.items.flatMap(item => item.type === 'text' ? [item.text] : []).join('');
  if (!text.trim()) throw new Error('Nimi returned no text');
  return text;
}
