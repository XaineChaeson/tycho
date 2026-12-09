// The host returns source-language setting descriptions and context labels. Localize their display
// fields for the English sample while retaining the actual values, assembled prompt and byte counts.
const notifications: Record<string, [string, string]> = {
  'push.quietHoursEnabled': ['Enable quiet hours', 'Collect non-urgent interruptions in a digest until the quiet period ends.'],
  'push.quietHoursStart': ['Quiet hours start', 'Enter the first quiet minute in 24-hour time. The interval can cross midnight.'],
  'push.quietHoursEnd': ['Quiet hours end', 'At this time normal delivery resumes and queued digests can be sent.'],
  'push.quietHoursUtcOffsetMinutes': ['Time zone offset in minutes', 'Enter minutes east of UTC. Use 0 for UTC or 480 for UTC+08:00.'],
  'push.quietHoursAllowUrgentBypass': ['Allow urgent interruptions', 'During quiet hours, deliver immediately only when the event itself is explicitly marked urgent.'],
  'push.digestWindowMs': ['Digest window', 'Collect events for this interval before sending a digest. Use zero to send on the next scan.'],
  'push.remindMs': ['Reminder interval', 'Repeat reminders for outstanding decisions, blocked threads and expired accounts after this interval.'],
  'push.remindMax': ['Maximum reminders per item', 'Set zero to send only the first reminder.'],
  'push.resultWindowMs': ['Result digest window', 'Send the first result immediately and group further results from the same agent during this interval.'],
  'push.daily': ['Daily digest', 'Send a daily summary when enabled.'],
  'push.dailyAt': ['Daily digest time', 'Send the daily summary at this local time.'],
};
const contextLabels: Record<string, string> = {
  charter: 'Identity and responsibilities', resident_wiki: 'Resident Wiki text', wiki_catalog: 'On-demand Wiki index',
  skills: 'Skills', tools_and_runtime: 'Tools and runtime', task_brief: 'Dispatch materials',
};
export function localizeDemoLabels(seedMap: Record<string, unknown>) {
  const page = seedMap['/api/settings'] as { settings: { key: string; title: string; help: string }[] };
  for (const setting of page.settings) {
    const entry = notifications[setting.key];
    if (entry) [setting.title, setting.help] = entry;
  }
  for (const [path, response] of Object.entries(seedMap)) {
    if (/^\/api\/tasks\/[^/?]+$/.test(path)) {
      const detail = response as { runs?: { report_files?: { name: string }[] }[] };
      for (const run of detail.runs ?? []) {
        for (const file of run.report_files ?? []) if (file.name === '最后回复') file.name = 'Final response';
      }
    }
    if (!path.includes('/context-preview?')) continue;
    const preview = response as { layers: { kind: string; label: string; items: { source_name?: string; source?: string; reason?: string; exposure?: string }[] }[] };
    for (const layer of preview.layers) {
      if (contextLabels[layer.kind]) layer.label = contextLabels[layer.kind]!;
      if (layer.kind !== 'skills') continue;
      for (const skill of layer.items) {
        if (skill.source === 'host_directory') skill.source_name = 'Host skill directory';
        if (skill.exposure === 'catalog_index') skill.reason = 'The lead gets the name and summary. Dispatch delivers the skill according to machine scope.';
        if (skill.exposure === 'round_snapshot') skill.reason = 'The run receives the skill through its brief or snapshot, within its assigned scope and budget.';
      }
    }
  }
}
