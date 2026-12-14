import type { ModelConflict as ModelConflictCode } from '../shared/router-model.ts';
export type { ModelConflictCode };

export class InputError extends Error {
  override name = 'InputError';
}

export class WikiPageMissingError extends InputError {}

export class RevisionConflict extends InputError {
  readonly revision: number;

  constructor(revision: number) {
    super(`任务已是修订 ${revision}，请重新读取后再修改`);
    this.revision = revision;
  }
}

export class DegradedError extends Error {
  override name = 'DegradedError';
}

// The request is understood and would cost something the caller has not agreed to yet.
// `detail` says what, for the caller to show before asking again with its consent.
export class ConfirmationRequired extends Error {
  override name = 'ConfirmationRequired';
  readonly detail: Record<string, unknown>;

  constructor(message: string, detail: Record<string, unknown>) {
    super(message);
    this.detail = detail;
  }
}

export class ConfigConflict extends InputError {
  constructor(message = "配置已变更，请重新读取后再保存") {
    super(message);
  }
}

export class ModelConflict extends ConfigConflict {
  readonly code: ModelConflictCode;
  readonly detail?: Record<string, unknown>;

  constructor(code: ModelConflictCode, message: string, detail?: Record<string, unknown>) {
    super(message);
    this.name = 'ModelConflict';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

export class AttemptInProgressError extends ConfigConflict {
  readonly code = 'ATTEMPT_IN_PROGRESS' as const;

  constructor(message = '该机器此执行器已有进行中的安装或修复尝试，请等待结果或核对状态后再试') {
    super();
    this.message = message;
  }
}

export class RepairPlanStaleError extends ConfigConflict {
  readonly code = 'PLAN_STALE_OR_NOT_ELIGIBLE' as const;

  constructor(message = '目标机器的执行器方案或版本已变化，未提交修复，请先重新核对') {
    super();
    this.message = message;
  }
}

export class RepairRequestConflictError extends ConfigConflict {
  readonly code = 'REQUEST_ID_CONFLICT' as const;

  constructor(message = '同一请求号（request_id）已绑定不同的修复或恢复意图，已拒绝冲突重用，请使用新的请求号') {
    super();
    this.message = message;
  }
}

export type AssistGateCode =
  | 'HELPER_NOT_TRUSTED'
  | 'HELPER_CONFIG_INSECURE_PERMISSIONS'
  | 'ACTION_NOT_IN_ALLOWLIST';

export class AssistGateError extends InputError {
  readonly code: AssistGateCode;

  constructor(code: AssistGateCode, message: string) {
    super(message);
    this.code = code;
  }
}
