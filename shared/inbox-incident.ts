export interface InboxIncident {
  id: string;
  kind: 'breaker' | 'join' | 'device' | 'delivery';
  note?: string | null;
  task_id?: string;
  label: string;
  title: string;
  project_id: string | null;
  at: string;
  active: boolean;
}
