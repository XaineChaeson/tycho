import enSchedule from './schedule.json' with { type: 'json' };
import enCore from './core.json' with { type: 'json' };
import enShared from './shared.json' with { type: 'json' };
import enProject from './project.json' with { type: 'json' };
import enTask from './task.json' with { type: 'json' };
import enAccounts from './accounts.json' with { type: 'json' };
import enMachines from './machines.json' with { type: 'json' };
import enKnowledge from './knowledge.json' with { type: 'json' };
import enSettings from './settings.json' with { type: 'json' };
import enV1 from './v1.json' with { type: 'json' };

export default {
  ...enSchedule,
  ...enCore,
  ...enShared,
  ...enProject,
  ...enTask,
  ...enAccounts,
  ...enMachines,
  ...enKnowledge,
  ...enSettings,
  ...enV1,
};
