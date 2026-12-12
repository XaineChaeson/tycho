import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SETTINGS } from '../../service/settings.ts';
import english from '../../shared/locales/en/settings.json' with { type: 'json' };
import extraHelp from './settings-help.en.json' with { type: 'json' };
import chinese from '../../shared/locales/zh-CN/settings.json' with { type: 'json' };

const groupKeys = Object.fromEntries(Object.entries(chinese).filter(([key]) => key.startsWith('set.group.'))
  .map(([key, label]) => [label, key.slice('set.group.'.length)]));
Object.assign(groupKeys, { '知识': 'knowledge', '执行器默认档位': 'tiers' });
export const settingGroups = Object.entries(Object.groupBy(Object.entries(SETTINGS), ([, def]) => def.group))
  .map(([name, rows]) => {
    const id = groupKeys[name];
    if (!id) throw Error('Missing setting group translation: ' + name);
    return { name, id, en: id === 'tiers' ? 'Executor defaults' : english['set.group.' + id], rows };
  });
const escapeCell = s => s.replaceAll('|', '\\|').replaceAll('\n', ' ');
export function writeSettings(dir, en, page) {
  const groupsDir = join(dir, 'settings');
  rmSync(groupsDir, { recursive: true, force: true });
  mkdirSync(groupsDir);
  page('settings', en ? 'Settings by group' : '按分组查配置项', [
    en ? 'Search System for visible settings. Use `tycho config list --internal` for the full list. Each group lists every registered key and its factory default. Duration defaults are stored in milliseconds.' :
      '在「系统」搜索可见设置，用 `tycho config list --internal` 查看完整列表。下面按登记组列出所有键和出厂默认值。时长默认数值以毫秒计。',
    '', ...settingGroups.map(g => '- [' + (en ? g.en : g.name) + '](' + g.id + '/) (' + g.rows.length + ')'),
  ]);
  for (const group of settingGroups) {
    page('settings/' + group.id, en ? group.en : group.name, [
      en ? 'Read each row as key, stored type, default and when a saved change takes effect.' :
        '按行核对设置键、存储类型、默认值和保存后的生效时间。',
      '', en ? '| Key | Type | Default | Takes effect | Description |' : '| 设置键 | 类型 | 默认值 | 生效时间 | 说明 |',
      '| --- | --- | --- | --- | --- |',
      ...group.rows.map(([key, def]) => {
        const type = def.choices ? def.type + ' (' + def.choices.join(', ') + ')' : def.type;
        const timing = def.restart ? (en ? 'Restart' : '重启服务') : (en ? 'On next use' : '下次使用');
        const help = en ? english['set.item.' + key + '.help'] || extraHelp[key] || (key.startsWith('tier.default.') && 'Inherited per tier by managed, machine-local and pool logins. Applies from the next dispatch.') : def.help;
        if (!help) throw Error('Missing setting description: ' + key);
        return '| <span id="' + key + '"></span>`' + key + '` | ' + type + ' | `' + escapeCell(JSON.stringify(def.default)) +
          '` | ' + timing + ' | ' + escapeCell(help.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('://', '&#58;//')) + ' |';
      }),
    ]);
  }
}
