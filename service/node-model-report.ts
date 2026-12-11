import type { ModelInfo } from '../adapters/types.ts';
import { NODE_MODELS_MAX, NODE_MODEL_EFFORTS_MAX, type NodeExecutorStatus } from '../shared/node-protocol.ts';
import { InputError } from './errors.ts';

// The models part of one executor's report: the list its own command gave on that machine, or
// why there is none. Rebuilt field by field, so that only what the protocol names is kept and
// shown, whatever else an entry carried.
export function asModels(value: unknown, executor: string, line: (text: unknown, what: string) => string): NonNullable<NodeExecutorStatus['models']> {
  const held = value as Partial<NonNullable<NodeExecutorStatus['models']>> | undefined;
  if (held === null || typeof held !== 'object') throw new InputError(`${executor} 的模型报告不是一份记录`);
  if (!Array.isArray(held.list)) throw new InputError(`${executor} 的模型报告不是一张清单`);
  if (held.list.length > NODE_MODELS_MAX) throw new InputError(`${executor} 报告的模型太多（超过 ${NODE_MODELS_MAX} 个）`);
  const list = modelList(held.list, executor, line);
  let byRoute: Record<string, ModelInfo[]> | undefined;
  if (held.by_route !== undefined) {
    if (!held.by_route || typeof held.by_route !== 'object' || Array.isArray(held.by_route)) throw new InputError('模型线路清单无效');
    const entries = Object.entries(held.by_route);
    if (entries.length > NODE_MODELS_MAX) throw new InputError('模型线路太多');
    byRoute = Object.create(null) as Record<string, ModelInfo[]>;
    let total = 0;
    for (const [name, rows] of entries) {
      if (!Array.isArray(rows) || (total += rows.length) > NODE_MODELS_MAX) throw new InputError('线路模型清单无效或太长');
      byRoute[line(name, '模型线路')] = modelList(rows, executor, line);
    }
  }
  return { list, ...(byRoute ? { by_route: byRoute } : {}), ...(held.error == null ? {} : { error: line(held.error, '模型的说明') }) };
}

function modelList(rows: unknown[], executor: string, line: (text: unknown, what: string) => string): ModelInfo[] {
  return rows.map((each: unknown): ModelInfo => {
    const model = each as Partial<ModelInfo> | undefined;
    if (model === null || typeof model !== 'object') throw new InputError(`${executor} 报告的一个模型不是一份记录`);
    const id = line(model.id, '模型名');
    if (id.trim() === '') throw new InputError(`${executor} 报告的一个模型没有名字`);
    if (model.efforts != null && !Array.isArray(model.efforts)) throw new InputError(`${executor} 的模型 ${id} 的推理强度不是一张清单`);
    if (model.efforts != null && model.efforts.length > NODE_MODEL_EFFORTS_MAX) throw new InputError(`${executor} 的模型 ${id} 的推理强度太多（超过 ${NODE_MODEL_EFFORTS_MAX} 个）`);
    if (model.hidden != null && typeof model.hidden !== 'boolean') throw new InputError(`${executor} 的模型 ${id} 藏没藏起来不是一个是或否`);
    return {
      id,
      ...(model.name == null ? {} : { name: line(model.name, '模型的显示名') }),
      ...(model.efforts == null ? {} : { efforts: model.efforts.map((effort) => line(effort, '模型的推理强度')) }),
      ...(model.defaultEffort == null ? {} : { defaultEffort: line(model.defaultEffort, '模型的默认推理强度') }),
      ...(model.hidden == null ? {} : { hidden: model.hidden }),
      ...(typeof model.multimodal === 'boolean' ? { multimodal: model.multimodal } : {}),
    };
  });
}
