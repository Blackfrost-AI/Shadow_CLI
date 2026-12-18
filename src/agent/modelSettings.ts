import type { ModelEntry, ShadowConfig } from '../config.js';
import { familyProfile, resolveParallelTools } from '../config/familyProfiles.js';
import type { Effort, Provider } from '../provider/provider.js';

type SettingsDefaults = Pick<ShadowConfig,
  'temperature' | 'topP' | 'presencePenalty' | 'repetitionPenalty' |
  'parallelTools' | 'explicitKeys' | 'baseUrl' | 'selfHosted'
>;

/** Direct integrations may construct their own Provider. Only infer an entry when
 * both the model and endpoint agree. A real factory selection always wins. */
export function matchingPreset(cfg: ShadowConfig, provider: Provider, model: string): ModelEntry | undefined {
  if (provider.selection || cfg.connection) return undefined;
  const endpoint = (url?: string) => url?.replace(/\/+$/, '') ?? '';
  const target = endpoint(provider.baseUrl ?? cfg.baseUrl);
  const candidates = cfg.models?.filter((m) => !m.disabled && !m.connection &&
    m.provider === provider.name && m.model === model && endpoint(m.baseUrl) === target);
  return candidates?.length === 1 ? candidates[0] : candidates?.find((m) => m.label === cfg.lastModel);
}

export function modelEffortScale(provider: Provider, model: string, entry?: ModelEntry): readonly Effort[] | undefined {
  const selected = provider.selection?.wireModel === model ? provider.selection : undefined;
  const scale = selected ? selected.effortScale : entry?.capabilities?.effortScale;
  if (scale) return scale;
  return provider.name === 'openai' ? familyProfile(model)?.effortScale : undefined;
}

/** Recompute all model-dependent controls together, including for the first
 * retry on a new endpoint. Never inherit sampling overrides from a previous preset. */
export function modelSettings(
  cfg: SettingsDefaults | undefined, provider: Provider, model: string, entry?: ModelEntry,
) {
  const preset = provider.selection?.wireModel === model ? provider.selection : entry;
  return {
    temperature: preset?.temperature ?? cfg?.temperature,
    topP: preset?.topP ?? cfg?.topP,
    presencePenalty: preset?.presencePenalty ?? cfg?.presencePenalty,
    repetitionPenalty: preset?.repetitionPenalty ?? cfg?.repetitionPenalty,
    effortScale: modelEffortScale(provider, model, entry),
    baseUrl: provider.baseUrl ?? entry?.baseUrl ?? cfg?.baseUrl,
    selfHosted: provider.selfHosted ?? entry?.selfHosted ?? cfg?.selfHosted,
    parallelTools: cfg ? resolveParallelTools(cfg, model) : familyProfile(model)?.parallelTools,
  };
}
