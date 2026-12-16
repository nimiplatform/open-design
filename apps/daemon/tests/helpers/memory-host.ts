import { beforeEach, expect, vi } from 'vitest';
import * as host from '../../src/nimi-host-client.js';

export const memoryProvider = { kind: 'nimi', model: 'Nimi', credentialSource: 'Nimi Home' };

// Keep the extractor, parsing, filters, records and on-disk writers real.
// A failed direct request can be swallowed by the extractor, so check it at teardown.
export function useMemoryHost(entries: unknown[] = []) {
  const generate = vi.fn<typeof host.generateWorkspaceText>();
  beforeEach(() => {
    generate.mockReset().mockResolvedValue(JSON.stringify({ entries }));
    const workspace = vi.spyOn(host, 'generateWorkspaceText').mockImplementation(generate);
    const directFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error('Unexpected direct provider request'));
    vi.stubGlobal('fetch', directFetch);
    return () => {
      workspace.mockRestore();
      vi.unstubAllGlobals();
      expect(directFetch).not.toHaveBeenCalled();
    };
  });
  return generate;
}
