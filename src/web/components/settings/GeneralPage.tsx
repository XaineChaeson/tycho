import { useQuery } from '@tanstack/react-query'
import { Monitor, Moon, Sun } from 'lucide-react'
import { desktopBridge, type ThemeChoice } from '../../desktop.ts'
import { useLocale, useTheme } from '../../lib/i18n-react.ts'
import { Button, IdChip, Lozenge, PageHeader, SettingRow, SettingsGroup } from '../ui/index.ts'

export function GeneralPage() {
  const { lang, setLanguage, tr } = useLocale()
  const { theme, setTheme } = useTheme()
  const deskInfo = desktopBridge.info()
  const { data: localNode } = useQuery({ queryKey: ['desktop-node-status'], queryFn: () => desktopBridge.nodeStatus(), enabled: Boolean(deskInfo) })
  const mod = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl + '
  const themes: Array<[ThemeChoice, string, typeof Monitor]> = [['auto', tr('跟随系统'), Monitor], ['light', tr('浅色'), Sun], ['dark', tr('深色'), Moon]]
  const shortcuts: Array<[string, string]> = [[tr('搜索'), `${mod}K`], [tr('新建对话'), `${mod}O`], [tr('收起侧栏'), `${mod}B`], [tr('聚焦输入框'), `${mod}Shift + F`], [tr('添加附件'), `${mod}Shift + U`], [tr('键盘快捷键'), `${mod}/`], [tr('发送消息'), 'Enter'], [tr('换行'), 'Shift + Enter']]
  return (
    <div className="flex flex-col gap-5">
      <PageHeader title={tr('常规')} />
      <SettingsGroup title={tr('外观与主题')}>
        <SettingRow label={tr('语言')}>
          <div className="flex items-center gap-1.5" role="group" aria-label={tr('语言')}>
            <Button size="sm" active={lang === 'zh-CN'} aria-pressed={lang === 'zh-CN'} onClick={() => setLanguage('zh-CN')}>中文</Button>
            <Button size="sm" active={lang === 'en'} aria-pressed={lang === 'en'} onClick={() => setLanguage('en')}>English</Button>
          </div>
        </SettingRow>
        <SettingRow label={tr('外观与主题')}>
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={tr('外观与主题')}>
            {themes.map(([id, label, Icon]) => <Button key={id} size="sm" active={theme === id} aria-pressed={theme === id} onClick={() => setTheme(id)}><Icon className="h-3.5 w-3.5" aria-hidden="true" />{label}</Button>)}
          </div>
        </SettingRow>
      </SettingsGroup>
      {deskInfo && (
        <SettingsGroup title={tr('桌面端状态')}>
          <SettingRow label={deskInfo.platform || 'Desktop'} description={deskInfo.version ? tr('版本 {0}', deskInfo.version) : undefined}>{deskInfo.installId && <IdChip id={deskInfo.installId} prefix={tr('桌面端标识')} />}</SettingRow>
          <SettingRow label={tr('本机执行节点运行中')}><Lozenge tone={localNode?.running ? 'success' : 'neutral'}>{localNode?.running ? tr('在线') : tr('离线')}</Lozenge></SettingRow>
        </SettingsGroup>
      )}
      <SettingsGroup title={tr('键盘快捷键')} description={tr('将文件拖到对话，或直接粘贴到输入框。')}>
        {shortcuts.map(([label, keys]) => <SettingRow key={label} label={label}><kbd className="rounded-chip border border-border bg-subtle px-2 py-0.5 font-code text-micro text-content">{keys}</kbd></SettingRow>)}
      </SettingsGroup>
    </div>
  )
}
