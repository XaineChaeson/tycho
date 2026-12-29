import {
  Activity, ArrowLeft, BookOpen, Cpu, KeyRound, MessageSquare, Search, Shield, Sliders, Sparkles,
  Webhook, Wrench, X,
} from 'lucide-react'
import { Suspense, lazy, useMemo, useState, type ComponentType } from 'react'
import { useLocale, type I18nKey } from '../../lib/i18n-react.ts'
import { getReturnRoute, navigate, navigateSettings, type SettingsSection } from '../../lib/router.ts'
import { Button, INPUT_CLS, Select, SkeletonCard, cn, type SelectOption } from '../ui/index.ts'
import { TychoLogo } from '../ui/BrandMark.tsx'
import { UpdateAvailableBanner } from '../shell/UpdateAvailableBanner.tsx'
import { AccountsPage } from './AccountsPage.tsx'
import { GeneralPage } from './GeneralPage.tsx'
import { NodesPage } from './NodesPage.tsx'
import { SecurityPage } from './SecurityPage.tsx'

const UsagePage = lazy(() => import('./UsagePage.tsx').then((m) => ({ default: m.UsagePage })))
const ChannelsPage = lazy(() => import('./ChannelsPage.tsx').then((m) => ({ default: m.ChannelsPage })))
const WebhooksPage = lazy(() => import('./WebhooksPage.tsx').then((m) => ({ default: m.WebhooksPage })))
const SkillsPage = lazy(() => import('./SkillsPage.tsx').then((m) => ({ default: m.SkillsPage })))
const WikiAdminPage = lazy(() => import('./WikiAdminPage.tsx').then((m) => ({ default: m.WikiAdminPage })))
const MaintenancePage = lazy(() => import('./MaintenancePage.tsx').then((m) => ({ default: m.MaintenancePage })))

type NavItem = {
  id: SettingsSection
  matches: SettingsSection[]
  labelKey: I18nKey
  keywords: string
  icon: ComponentType<{ className?: string }>
}

const GROUPS: Array<{ titleKey: I18nKey; items: NavItem[] }> = [
  {
    titleKey: '工作台与账号',
    items: [
      { id: 'general', matches: ['general'], labelKey: '常规', keywords: 'general theme language desktop shortcuts 主题 语言 快捷键', icon: Sliders },
      { id: 'accounts', matches: ['accounts'], labelKey: '账号', keywords: 'accounts login oauth identity 登录 账号 偏好', icon: KeyRound },
      { id: 'usage', matches: ['usage'], labelKey: '用量', keywords: 'usage quota tokens cost agy codex 额度 用量 费用', icon: Activity },
    ],
  },
  {
    titleKey: '执行环境',
    items: [
      { id: 'nodes', matches: ['nodes', 'nodes/updates'], labelKey: '节点与工具', keywords: 'nodes machines drivers updates matrix 节点 机器 升级 版本', icon: Cpu },
    ],
  },
  {
    titleKey: '集成与消息',
    items: [
      { id: 'channels', matches: ['channels', 'channels/notifications'], labelKey: '消息渠道', keywords: 'channels wecom wechat dnd digest notifications 企微 微信 免打扰 通知', icon: MessageSquare },
      { id: 'webhooks', matches: ['webhooks'], labelKey: 'Webhooks', keywords: 'webhooks inbound sources rotate queue events 回调 密钥 队列', icon: Webhook },
    ],
  },
  {
    titleKey: '知识与技能',
    items: [
      { id: 'skills', matches: ['skills'], labelKey: '个人技能', keywords: 'skills git grants adopt rollback 技能 授权 回滚', icon: Sparkles },
      { id: 'wiki', matches: ['wiki'], labelKey: '知识库管理', keywords: 'wiki vault git sync lint grants 知识库 同步 权限', icon: BookOpen },
    ],
  },
  {
    titleKey: '安全与系统',
    items: [
      { id: 'security', matches: ['security'], labelKey: '安全', keywords: 'security admissions passphrase desktop sessions 准入 口令 桌面端 会话', icon: Shield },
      { id: 'maintenance', matches: ['maintenance', 'maintenance/receipts'], labelKey: '系统维护', keywords: 'maintenance drain doctor backup restore receipts 维护 排空 巡检 备份 投递', icon: Wrench },
    ],
  },
]

const WIDE = new Set<SettingsSection>([
  'usage', 'nodes', 'nodes/updates', 'webhooks', 'skills', 'wiki', 'maintenance', 'maintenance/receipts',
])

function HighlightText({ text, query }: { text: string; query: string }) {
  const q = query.trim()
  if (!q) return <>{text}</>
  const idx = text.toLowerCase().indexOf(q.toLowerCase())
  if (idx === -1) return <>{text}</>
  return (
    <>
      {text.slice(0, idx)}
      <mark className="rounded-chip bg-accent-soft px-0.5 text-accent">{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  )
}

export function SettingsShell({ section }: { section: SettingsSection }) {
  const { tr } = useLocale()
  const [filter, setFilter] = useState('')

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase()
    if (!q) return GROUPS
    return GROUPS
      .map((g) => ({
        ...g,
        items: g.items.filter((it) => `${tr(it.labelKey)} ${it.keywords}`.toLowerCase().includes(q)),
      }))
      .filter((g) => g.items.length > 0)
  }, [filter, tr])

  const activeParent = useMemo<SettingsSection>(
    () => GROUPS.flatMap((g) => g.items).find((it) => it.matches.includes(section))?.id ?? 'general',
    [section],
  )

  const mobileOptions = useMemo<SelectOption<SettingsSection>[]>(
    () =>
      GROUPS.flatMap((g) =>
        g.items.map((it) => {
          const Icon = it.icon
          return {
            value: it.id,
            label: tr(it.labelKey),
            group: tr(g.titleKey),
            icon: <Icon className="h-4 w-4" />,
          }
        }),
      ),
    [tr],
  )

  const page =
    section === 'general' ? <GeneralPage />
      : section === 'accounts' ? <AccountsPage />
        : section === 'usage' ? <UsagePage />
          : section === 'nodes' || section === 'nodes/updates' ? <NodesPage tab={section === 'nodes/updates' ? 'updates' : 'nodes'} />
            : section === 'channels' || section === 'channels/notifications' ? <ChannelsPage tab={section === 'channels/notifications' ? 'notifications' : 'channels'} />
              : section === 'webhooks' ? <WebhooksPage />
                : section === 'skills' ? <SkillsPage />
                  : section === 'wiki' ? <WikiAdminPage />
                    : section === 'security' ? <SecurityPage />
                      : <MaintenancePage tab={section === 'maintenance/receipts' ? 'receipts' : 'maintenance'} />

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-ground">
      <UpdateAvailableBanner />
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <div className="flex items-center gap-2 border-b border-border bg-rail px-3 py-2 md:hidden">
        <Button size="sm" variant="ghost" onClick={() => navigate(getReturnRoute())}>
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          <span>{tr('返回工作区')}</span>
        </Button>
        <div className="min-w-0 flex-1">
          <Select<SettingsSection>
            ariaLabel={tr('设置')}
            value={activeParent}
            onValueChange={(next) => navigateSettings(next)}
            options={mobileOptions}
            searchable={false}
          />
        </div>
      </div>

      <aside className="hidden md:flex md:w-[224px] md:shrink-0 md:flex-col md:border-r md:border-border bg-rail">
        <div className="flex h-[var(--topbar-height)] items-center gap-2 border-b border-border-subtle px-3">
          <TychoLogo size={20} />
          <span className="truncate text-ui font-semibold tracking-[var(--tracking-tight)] text-content">
            tycho
          </span>
          <span aria-hidden="true" className="text-caption text-content-tertiary">/</span>
          <span className="truncate text-caption font-medium text-content-secondary">
            {tr('设置')}
          </span>
        </div>
        <div className="flex flex-col gap-2 border-b border-border-subtle p-3">
          <Button variant="ghost" className="justify-start px-2" onClick={() => navigate(getReturnRoute())}>
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>{tr('返回工作区')}</span>
          </Button>
          <search aria-label={tr('筛选设置')} className="relative flex items-center">
            <Search
              className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-content-tertiary"
              aria-hidden="true"
            />
            <input
              type="search"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && filter) {
                  e.stopPropagation()
                  setFilter('')
                }
              }}
              aria-label={tr('筛选设置…')}
              placeholder={tr('筛选设置…')}
              className={cn(INPUT_CLS, 'w-full min-w-0 pl-8', filter && 'pr-7 [@media(pointer:coarse)]:pr-11')}
            />
            {filter && (
              <button
                type="button"
                aria-label={tr('清空')}
                onClick={() => setFilter('')}
                className="absolute right-1.5 [@media(pointer:coarse)]:right-0 inline-flex min-h-[24px] min-w-[24px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] items-center justify-center rounded-chip text-content-tertiary hover:bg-hover hover:text-content cursor-pointer"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </search>
        </div>

        <nav aria-label={tr('设置')} className="flex-1 overflow-y-auto p-2.5">
          {filtered.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-3 py-8 text-center">
              <p className="m-0 text-caption text-content-secondary">{tr('未找到匹配设置')}</p>
              <Button size="sm" variant="ghost" onClick={() => setFilter('')}>
                {tr('重置筛选')}
              </Button>
            </div>
          ) : (
            filtered.map((g, gi) => (
              <div key={g.titleKey} className={cn(gi > 0 && 'mt-3.5 border-t border-border-subtle pt-3.5')}>
                <div className="px-2.5 pb-1.5 text-caption font-semibold text-content">
                  {tr(g.titleKey)}
                </div>
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                  {g.items.map((it) => {
                    const active = it.matches.includes(section)
                    const Icon = it.icon
                    return (
                      <li key={it.id}>
                        <button
                          type="button"
                          aria-current={active ? 'page' : undefined}
                          onClick={() => navigateSettings(it.id)}
                          className={cn(
                            'relative flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full items-center gap-2.5 rounded-control px-2.5 py-1.5 text-left text-ui cursor-pointer transition-[background-color,color] duration-[var(--duration-fast)] ease-ui',
                            active
                              ? 'bg-selected font-semibold text-accent before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[3px] before:rounded-pill before:bg-accent'
                              : 'text-content hover:bg-hover',
                          )}
                        >
                          <Icon
                            className={cn(
                              'h-4 w-4 shrink-0',
                              active ? 'text-accent' : 'text-content-secondary',
                            )}
                            aria-hidden="true"
                          />
                          <span className="truncate">
                            <HighlightText text={tr(it.labelKey)} query={filter} />
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </div>
            ))
          )}
        </nav>
      </aside>

      <main className="min-w-0 flex-1 overflow-y-auto bg-ground px-4 py-6 sm:px-8">
        <div className={cn('mx-auto w-full', WIDE.has(section) ? 'max-w-[1080px]' : 'max-w-[820px]')}>
          <Suspense fallback={<SkeletonCard rows={4} />}>{page}</Suspense>
        </div>
      </main>
      </div>
    </div>
  )
}
