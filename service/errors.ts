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
