// Batch 3 exclusive slot (`console/src/v1/inbox/**`): mounts real DecisionsPage inside v1 shell.
import { DecisionsPage } from '@/pages/decisions';

export default function V1InboxPage() {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip">
      <DecisionsPage />
    </div>
  );
}
