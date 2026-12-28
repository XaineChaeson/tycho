import { useQuery } from '@tanstack/react-query'
import { ArrowRight, Keyboard, Languages, Laptop, Monitor, Moon, Palette, Sun } from 'lucide-react'
import { Fragment } from 'react'
import { desktopBridge, type ThemeChoice } from '../../desktop.ts'
import { useLocale, useTheme } from '../../lib/i18n-react.ts'
import { navigateSettings } from '../../lib/router.ts'
import {
  Button, IdChip, PageHeader, RadioCardGroup, SegmentedControl, SettingRow, SettingsGroup,
  StatusDot, type RadioCardOption,
} from '../ui/index.ts'

function MiniWindow({ scheme }: { scheme: 'light' | 'dark' }) {
  const schemeCls = scheme === 'light' ? '[color-scheme:light]' : '[color-scheme:dark]'
  return (
    <div
      aria-hidden="true"
      className={`${schemeCls} flex h-full w-full overflow-hidden bg-ground text-content`}
    >
      <div className="flex w-[28%] flex-col gap-1.5 border-r border-border-subtle bg-rail p-2">
        <div className="h-1.5 w-3/4 rounded-pill bg-accent" />
        <div className="h-1.5 w-full rounded-pill bg-subtle" />
        <div className="h-1.5 w-2/3 rounded-pill bg-subtle" />
      </div>
      <div className="flex flex-1 flex-col gap-1.5 bg-canvas p-2">
        <div className="flex items-center justify-between gap-1">
          <div className="h-1.5 w-1/2 rounded-pill bg-border-strong/50" />
          <div className="h-2.5 w-6 rounded-lozenge bg-accent" />
        </div>
        <div className="flex-1 rounded-lozenge border border-border-subtle bg-card p-1.5">
          <div className="h-1.5 w-5/6 rounded-pill bg-subtle" />
          <div className="mt-1 h-1.5 w-1/2 rounded-pill bg-subtle" />
        </div>
      </div>
    </div>
  )
}

function ThemePreview({ choice }: { choice: ThemeChoice }) {
  return (
    <div
      aria-hidden="true"
      className="h-[72px] w-full overflow-hidden rounded-control border border-border"
    >
      {choice === 'auto' ? (
        <div className="grid h-full w-full grid-cols-2 divide-x divide-border">
          <MiniWindow scheme="light" />
          <MiniWindow scheme="dark" />
        </div>
      ) : (
        <MiniWindow scheme={choice} />
      )}
    </div>
  )
}

function KeycapCombo({ keys }: { keys: string[] }) {
  return (
    <span className="inline-flex items-center gap-1">
      {keys.map((k, idx) => (
        <Fragment key={`${k}-${idx}`}>
          {idx > 0 && <span className="text-micro text-content-tertiary">+</span>}
          <kbd className="inline-flex min-w-[22px] items-center justify-center rounded-chip border border-border bg-subtle px-1.5 py-0.5 font-code text-micro text-content shadow-control">
            {k}
          </kbd>
        </Fragment>
      ))}
    </span>
  )
}

export function GeneralPage() {
  const { lang, setLanguage, tr } = useLocale()
  const { theme, setTheme } = useTheme()
  const deskInfo = desktopBridge.info()
  const { data: localNode } = useQuery({
    queryKey: ['desktop-node-status'],
    queryFn: () => desktopBridge.nodeStatus(),
    enabled: Boolean(deskInfo),
  })

  const isMac = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform)
  const modKey = isMac ? '⌘' : 'Ctrl'

  const themeOptions: RadioCardOption<ThemeChoice>[] = [
    {
      value: 'auto',
      label: tr('跟随系统'),
      icon: <Monitor className="h-4 w-4" />,
      preview: <ThemePreview choice="auto" />,
    },
    {
      value: 'light',
      label: tr('浅色'),
      icon: <Sun className="h-4 w-4" />,
      preview: <ThemePreview choice="light" />,
    },
    {
      value: 'dark',
      label: tr('深色'),
      icon: <Moon className="h-4 w-4" />,
      preview: <ThemePreview choice="dark" />,
    },
  ]

  const navShortcuts: Array<{ label: string; keys: string[] }> = [
    { label: tr('搜索'), keys: [modKey, 'K'] },
    { label: tr('新建对话'), keys: [modKey, 'O'] },
    { label: tr('收起侧栏'), keys: [modKey, 'B'] },
    { label: tr('键盘快捷键'), keys: [modKey, '/'] },
  ]

  const chatShortcuts: Array<{ label: string; keys: string[] }> = [
    { label: tr('聚焦输入框'), keys: [modKey, 'Shift', 'F'] },
    { label: tr('添加附件'), keys: [modKey, 'Shift', 'U'] },
    { label: tr('侧边追问'), keys: ['Alt', 'B'] },
    { label: tr('发送消息'), keys: ['Enter'] },
    { label: tr('换行'), keys: ['Shift', 'Enter'] },
  ]

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={tr('常规')} subtitle={tr('外观与语言')} />

      <SettingsGroup
        icon={<Palette className="h-4 w-4" />}
        title={tr('外观与语言')}
      >
        <div className="flex flex-col gap-2.5 px-4 py-4">
          <div className="text-ui font-medium text-content">{tr('外观与主题')}</div>
          <RadioCardGroup<ThemeChoice>
            columns={3}
            ariaLabel={tr('外观与主题')}
            value={theme}
            onValueChange={setTheme}
            options={themeOptions}
          />
        </div>
        <SettingRow
          icon={<Languages className="h-4 w-4" />}
          label={tr('语言')}
        >
          <SegmentedControl
            ariaLabel={tr('语言')}
            value={lang}
            onValueChange={setLanguage}
            options={[
              { value: 'zh-CN', label: '中文' },
              { value: 'en', label: 'English' },
            ]}
          />
        </SettingRow>
      </SettingsGroup>

      {deskInfo && (
        <SettingsGroup
          icon={<Laptop className="h-4 w-4" />}
          title={tr('桌面端与本机节点')}
        >
          <SettingRow
            label={deskInfo.platform || 'Desktop'}
            description={deskInfo.version ? tr('版本 {0}', deskInfo.version) : undefined}
          >
            {deskInfo.installId && <IdChip id={deskInfo.installId} prefix={tr('桌面端标识')} />}
          </SettingRow>
          <SettingRow label={tr('本机执行节点运行中')}>
            <StatusDot
              tone={localNode?.running ? 'online' : 'offline'}
              label={localNode?.running ? tr('在线') : tr('离线')}
            />
            <Button size="sm" variant="ghost" onClick={() => navigateSettings('nodes')}>
              <span>{tr('查看节点')}</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </SettingRow>
        </SettingsGroup>
      )}

      <SettingsGroup
        icon={<Keyboard className="h-4 w-4" />}
        title={tr('键盘快捷键')}
        description={tr('在工作台和对话中快速导航与操作的快捷键。')}
      >
        <div className="grid grid-cols-1 divide-y divide-border-subtle sm:grid-cols-2 sm:divide-x sm:divide-y-0">
          {[
            { heading: tr('导航与工作区'), rows: navShortcuts },
            { heading: tr('对话与编辑'), rows: chatShortcuts },
          ].map((col) => (
            <div key={col.heading} className="flex flex-col">
              <div className="border-b border-border-subtle bg-rail/60 px-4 py-2 text-caption font-semibold text-content-secondary">
                {col.heading}
              </div>
              <div className="divide-y divide-border-subtle">
                {col.rows.map((item) => (
                  <div
                    key={item.label}
                    className="flex min-h-[44px] items-center justify-between gap-3 px-4 py-2.5 text-ui"
                  >
                    <span className="text-content">{item.label}</span>
                    <KeycapCombo keys={item.keys} />
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </SettingsGroup>
    </div>
  )
}
