import zhSchedule from './schedule.json' with { type: 'json' };
import zhCore from './core.json' with { type: 'json' };
import zhShared from './shared.json' with { type: 'json' };
import zhProject from './project.json' with { type: 'json' };
import zhTask from './task.json' with { type: 'json' };
import zhAccounts from './accounts.json' with { type: 'json' };
import zhMachines from './machines.json' with { type: 'json' };
import zhKnowledge from './knowledge.json' with { type: 'json' };
import zhSettings from './settings.json' with { type: 'json' };
import zhV1 from './v1.json' with { type: 'json' };

export default {
  ...zhSchedule,
  ...zhCore,
  ...zhShared,
  ...zhProject,
  ...zhTask,
  ...zhAccounts,
  ...zhMachines,
  ...zhKnowledge,
  ...zhSettings,
  ...zhV1,
};
