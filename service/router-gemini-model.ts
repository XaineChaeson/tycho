import { modelFields, type RouterModel } from '../shared/router-model.ts';

type Json = Record<string, any>;
function configOptionValues(session: Json, configId: string): string[] {
  const options = Array.isArray(session?.configOptions) ? session.configOptions : [];
  const match = options.find((item: Json) => item && typeof item === 'object' && item.id === configId);
  if (!match || !Array.isArray(match.options)) return [];
  return match.options
    .map((entry: Json) => (entry && typeof entry === 'object' && typeof entry.value === 'string' ? entry.value : ''))
    .filter(Boolean);
}

function availableModelIds(session: Json): string[] {
  const models = session?.models?.availableModels;
  if (!Array.isArray(models)) return [];
  return models
    .map((entry: Json) =>
      entry && typeof entry === 'object' && typeof entry.modelId === 'string' ? entry.modelId : '',
    )
    .filter(Boolean);
}

export async function applyGeminiModel(
  sessionId: string,
  session: Json,
  config: RouterModel,
  call: (method: string, params: unknown) => Promise<Json>,
) {
  const current = (answer: Json, id: string) =>
    Array.isArray(answer?.configOptions)
      ? answer.configOptions.find((row: Json) => row?.id === id)?.currentValue
      : undefined;
  let model = current(session, 'model') ?? session.models?.currentModelId;
  let effort = current(session, 'thought_level');
  const setOption = (configId: string, value: string) =>
    call('session/set_config_option', { sessionId, configId, value });
  const setModel = (modelId: string) => call('session/set_model', { sessionId, modelId });
  const models = availableModelIds(session);
  if (config.model) {
    const combined = config.effort && config.model + '-' + config.effort;
    let answer: Json;
    if (configOptionValues(session, 'model').includes(config.model)) answer = await setOption('model', config.model);
    else if (combined && models.includes(combined)) {
      const result = await setModel(combined);
      const actual = result?.models?.currentModelId ?? result?.currentModelId;
      if (actual && actual !== combined) throw new Error('requested effort unavailable');
      return actual ? modelFields(config.model, config.effort) : {};
    } else if (models.includes(config.model)) answer = await setModel(config.model);
    else {
      try {
        answer = await setModel(config.model);
      } catch {
        answer = await setOption('model', config.model);
      }
    }
    model = current(answer, 'model') ?? answer?.models?.currentModelId ?? answer?.currentModelId;
    effort = current(answer, 'thought_level');
  }
  if (config.effort) {
    const levels = configOptionValues(session, 'thought_level');
    if (levels.length && !levels.includes(config.effort)) throw new Error('requested effort unavailable');
    const answer = await setOption('thought_level', config.effort);
    model = current(answer, 'model') ?? model;
    effort = current(answer, 'thought_level');
    if (effort && effort !== config.effort) throw new Error('requested effort unavailable');
  }
  if (config.model && model && config.model !== model) throw new Error('requested model unavailable');
  return modelFields(model, effort);
}
