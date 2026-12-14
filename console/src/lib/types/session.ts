import type { InputKind } from '@shared/session-contract.ts';
import type { RouterModel } from '@shared/router-model.ts';
export type * from '@shared/session-contract.ts';

export interface TaskInput {
  id: string;
  run_id: string | null;
  text: string;
  state: string;
  created_at: string;
  kind?: InputKind;
  worker_model?: RouterModel | null;
  sender_origin?: import('@shared/client-device.ts').ResolvedMessageOrigin;
}
