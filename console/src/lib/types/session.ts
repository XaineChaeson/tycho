export type * from '@shared/session-contract.ts';

export interface TaskInput {
  id: string;
  run_id: string | null;
  text: string;
  state: string;
  created_at: string;
}
