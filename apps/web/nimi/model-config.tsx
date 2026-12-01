import { useCallback, useEffect, useState } from 'react';
import { useNimiAppSession } from '@nimiplatform/kit/auth/app';
import { ModelConfigAIConfigSurface } from '@nimiplatform/kit/features/model-config/ui';
import type { NimiAIConfigSnapshot } from '@nimiplatform/sdk';

const capabilities = ['text.generate', 'image.generate', 'video.generate', 'audio.synthesize', 'music.generate', 'audio.sound_effect.generate'];

export function OpenDesignModelConfig() {
  const { snapshot } = useNimiAppSession();
  const scope = snapshot.runtime.status === 'connected' ? snapshot.runtime.scope : null;
  const [config, setConfig] = useState<NimiAIConfigSnapshot | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const read = useCallback(async () => {
    if (!scope) return;
    setLoading(true);
    setError('');
    try {
      const result = await scope.client.aiConfig.get();
      scope.signal.throwIfAborted();
      setConfig(result);
    } catch (e) {
      if (!scope.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!scope.signal.aborted) setLoading(false);
    }
  }, [scope]);
  useEffect(() => { void read(); }, [read]);
  if (!scope) return null;
  return <ModelConfigAIConfigSurface context={{ owner: 'app-ai-config', appId: 'io.github.nimiplatform.open-design' }}
    language={navigator.language} capabilityContracts={capabilities}
    capabilities={config ? config.config?.capabilities ?? null : undefined}
    revision={config?.revision} effectiveSelections={config?.effectiveSelections}
    loading={loading} loadError={error || null} onRetry={() => void read()}
    listOptions={query => scope.client.aiConfig.listOptions(query)}
    onOverwrite={async intent => {
      const result = await scope.client.aiConfig.overwrite(intent);
      scope.signal.throwIfAborted();
      await read();
      return result;
    }}
  />;
}
