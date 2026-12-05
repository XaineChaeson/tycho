// 设置: how the service runs. One page per group, the groups down the side (a row that
// slides sideways on a phone), one search over all of them. Each item says what it is now,
// what it means behind 说明, and — only once something has been typed — offers to send or
// drop it.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ArrowUpCircle, ChevronRight, SlidersHorizontal } from 'lucide-react';
import { DEFAULT_LOCALE, normalizeLocale } from '@shared/i18n.ts';
import { changedByText, projectRouterErrors, routerLine, tierText } from '@shared/labels.ts';
import { loginName } from '@shared/logins.ts';
import { formatTime } from '@shared/time.ts';
import { TIER_IDS, isTierId, tierDecl, tierLabel, tierValueFrom, type TierId } from '@shared/tiers.ts';
import { Copyable, Fact, Facts, HashLink, Note, Problem } from '@/components/bits';
import { Badge } from '@/components/ui/badge';
import { TierRowEditor } from '@/components/login-form';
import { tierEditorOf } from '@/lib/accounts';
import { ConfigProposalsCard } from '@/components/config-proposals-card';
import { GitHubSetup } from '@/components/github-setup';
import { HostUpdateCard } from '@/components/host-update-card';
import { VersionUpdateDialog } from '@/components/version-update-dialog';
import { LocalePackManager } from '@/components/locale-pack-manager';
import { PageBar } from '@/components/page';
import { PassphraseSetup } from '@/components/passphrase-setup';
import { ProjectMessagingSettings } from '@/components/project-messaging-settings';
import { ImChannelsPanel, type ImChannelsTab } from '@/components/im-channels-panel';
import { Button } from '@/components/ui/button';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Input } from '@/components/ui/input';
import { Option, Select } from '@/components/ui/select';
import { SkeletonPage } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { EARLIER_CHANGE, useChange } from '@/hooks/use-change';
import { del, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { accountsQuery, hostUpdateQuery, settingsQuery, stateQuery } from '@/lib/queries';
import { isNumber, sameSetting, settingField, settingShown, settingValue, unitLabel, type LoginChoice } from '@/lib/settings';
import { loginChoices } from '@/lib/logins';
import type { Account, AccountsAndMachines, Setting, SettingsPage as Listing, Tier } from '@/lib/types';
import { cn } from '@/lib/utils';

const LEGACY_DISPATCH_KEYS = new Set([
  'dispatch.frontLead',
  'dispatch.order.light',
  'dispatch.order.standard',
]);
// `value` is the canonical `quota.warnPercent` setting (used %, 1..100);
// UI displays the remaining-quota threshold (`100 - value`) in ascending left-to-right order.
const WARN_PERCENT_PRESETS = [
  { value: 100, key: 'set.presets.off' },
  { value: 95, key: 'set.presets.aggressive' },
  { value: 85, key: 'set.presets.recommended' },
  { value: 75, key: 'set.presets.conservative' },
] as const;
const MACHINE_CAP_PRESETS = [0, 1, 2, 3, 4, 6] as const;
// The three the Router reads only when it starts.
const ROUTER_START_KEYS = ['router.cli', 'router.account', 'router.tier'];
// Two of them are not typed but picked from what the service knows of accounts: the
// account that logs the Router in, and one of that account's tiers. Empty is this
// computer's own login and the executor's own default tier.
const ROUTER_ACCOUNT = 'router.account';
const ROUTER_TIER = 'router.tier';
// Rows of the settings page that are no item of the list. They share its one-save lock.
const SECRET = 'wecom.secret';
const RESTART = 'router.restart';
const CHANGE = ['settings-change'];
// How long a row says saved after its answer landed.
const SAVED_MS = 2000;
// Backend `item.group` wire/URL identifiers sent by `service/settings.ts`.
const DEPLOYMENT = '部署信息'; // i18n-ignore
const GITHUB = 'GitHub';
// 跨项目协作 is no item of the list: its own block of the settings page, as GitHub's is.
const PROJECT_MESSAGING = 'project-messaging';
const LOGIN = '登录'; // i18n-ignore
const RELEASE_GROUP = '上线'; // i18n-ignore
const IM_CHANNELS = '消息通道'; // i18n-ignore
const LEGACY_WECOM = '企业微信'; // i18n-ignore
const LEGACY_WEIXIN = '微信'; // i18n-ignore
const GATEWAY_GROUP = '远程网关'; // i18n-ignore
const LEGACY_GATEWAY = '门牌'; // i18n-ignore
const GROUP_LABEL_KEYS: Record<string, string> = {
  dispatch: 'set.group.dispatch',
  '执行': 'set.group.runs', // i18n-ignore
  '账号': 'set.group.accounts', // i18n-ignore
  '机器': 'set.group.machines', // i18n-ignore
  '负责人': 'set.group.router', // i18n-ignore
  '消息通道': 'set.group.im', // i18n-ignore
  '通知': 'set.group.notices', // i18n-ignore
  '登录': 'set.group.login', // i18n-ignore
  '服务': 'set.group.service', // i18n-ignore
  '上线': 'set.group.release', // i18n-ignore
  '门牌': 'set.group.gateway', // i18n-ignore
  '远程网关': 'set.group.gateway', // i18n-ignore
  '备份': 'set.group.backup', // i18n-ignore
  '保留': 'set.group.retention', // i18n-ignore
  '知识': 'set.group.knowledge', // i18n-ignore
  '触发器': 'set.group.triggers', // i18n-ignore
  '入站来源': 'set.group.inbound', // i18n-ignore
  '部署信息': 'set.group.deployment', // i18n-ignore
  '企业微信': 'set.group.wecom', // i18n-ignore
  '微信': 'set.group.weixin', // i18n-ignore
  'project-messaging': 'set.msg.title',
};
// Values the owner reads as paths rather than prose.
const PATHS = ['file', 'directory', 'url'];

type Translate = ReturnType<typeof useI18n>['t'];

function displayGroup(group: string, t: Translate): string {
  if (group === '执行器默认档位') return t('set.executorTiers.title'); // i18n-ignore
  const key = GROUP_LABEL_KEYS[group];
  return key ? t(key) : group;
}

function itemTitle(item: Pick<Setting, 'key' | 'title' | 'tier' | 'executor'>, locale: string, hasOverride: boolean, t: Translate): string {
  if (item.key === 'ui.locale') return t('settings.languageTitle');
  if (item.tier && item.executor) return `${item.executor} · ${tierLabel(item.tier)}`;
  if (locale !== DEFAULT_LOCALE || hasOverride) {
    const key = `set.item.${item.key}.title`;
    const translated = t(key);
    if (translated !== key) return translated;
  }
  return item.title;
}

function itemHelp(item: Pick<Setting, 'key' | 'help' | 'tier'>, locale: string, hasOverride: boolean, t: Translate): string {
  if (item.key === 'ui.locale') return t('settings.languageHint');
  if (item.tier) return t('set.executorTiers.help');
  if (locale !== DEFAULT_LOCALE || hasOverride) {
    const key = `set.item.${item.key}.help`;
    const translated = t(key);
    if (translated !== key) return translated;
  }
  return item.help;
}

function itemEmpty(item: Pick<Setting, 'key' | 'empty' | 'tier'>, locale: string, hasOverride: boolean, t: Translate): string | undefined {
  if (item.tier) return t('set.executorTiers.empty');
  if (item.empty === undefined) return undefined;
  if (locale !== DEFAULT_LOCALE || hasOverride) {
    const key = `set.item.${item.key}.empty`;
    const translated = t(key);
    if (translated !== key) return translated;
  }
  return item.empty;
}

// By key: a row keeps what was typed and why it failed across the page's own reads.
interface Draft {
  field?: string | undefined;
  error?: string | undefined;
}

// `taken` is what an answer says of the page: the list for an item, less for the rows that are none.
type Save = <T>(key: string, request: () => Promise<T>, taken: (saved: T, page: Listing) => Partial<Listing>) => Promise<void>;

const listOf = (saved: { settings: Setting[] }): Partial<Listing> => ({ settings: saved.settings });

// Light can use the bound account's standard configuration.
const tiersOf = (accounts: Pick<Account, 'id' | 'tiers'>[] | undefined, bound: string): TierId[] => {
  const held: Record<string, Tier> = accounts?.find(({ id }) => id === bound)?.tiers ?? {};
  return TIER_IDS.filter((id) => tierValueFrom(held, id) !== undefined);
};

// What the Router's two rows offer: the empty choice, then what the service knows of
// accounts — the ones whose executor can be the Router, or the tiers the bound account can
// run (roles-and-tiers.md).
// `accounts` is undefined while that read is on its way or has failed. `empty` is what
// the service says an empty value stands for, so the row and its choice say one thing.
// `held` is the value in force: one this version will not take is offered back under its
// own name, marked as such, so the owner sees what the Router is stopped on.
function routerChoices(
  key: string,
  accounts: (Pick<Account, 'id' | 'name' | 'tiers' | 'executor' | 'can_route'> & { reason?: string })[] | undefined,
  bound: string,
  t: Translate,
  empty?: string,
  held = '',
): [string, string][] {
  const none = empty ?? (key === ROUTER_ACCOUNT ? t('set.router.noAccount') : t('set.router.noTier'));
  if (key === ROUTER_ACCOUNT) {
    return [
      ['', none],
      ...(accounts ?? []).map(({ id, name, executor, can_route, reason }): [string, string] => [
        id,
        reason
          ? t('set.router.accountOptionReason', { name, executor, reason })
          : can_route
            ? t('set.router.accountOption', { name, executor })
            : t('set.router.accountOptionUnsupported', { name, executor }),
      ]),
    ];
  }
  const offered = tiersOf(accounts, bound);
  return [
    ['', none],
    ...offered.map((id): [string, string] => [id, tierLabel(id)]),
    // A value in force this account cannot offer: a name it cannot run is shown under its
    // own name, and a name the system no longer uses is marked as such.
    ...(held === '' || offered.includes(held as TierId)
      ? []
      : [[held, isTierId(held) ? (bound && offered.length > 0 ? tierLabel(held) : held) : t('set.router.tierStale', { tier: held, stale: tierText.stale })] as [string, string]]),
  ];
}

// One item: what it is called and what it is now on the left, with what it means behind
// details; the control on the right, and — only once something has been typed — the buttons
// that send or drop it. Enter in the box is the same as the save button.
function Row({ id, label, current, summary, help, extra, control, actions, failure, onSubmit }: {
  id: string;
  label: string;
  current?: boolean;
  summary: ReactNode;
  help?: ReactNode;
  extra?: ReactNode;
  control: ReactNode;
  actions: ReactNode;
  failure?: string | undefined;
  onSubmit?: () => void;
}) {
  const { t } = useI18n();
  return (
    <form
      id={id}
      aria-current={current ? 'true' : undefined}
      className="scroll-my-4 border-b border-border px-4 py-3 transition-colors duration-300 last:border-b-0 aria-[current=true]:bg-brand-soft"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        onSubmit?.();
      }}
    >
      <div className="grid gap-x-8 gap-y-2.5 wide:grid-cols-[minmax(0,1fr)_minmax(0,320px)]">
        <div className="min-w-0">
          <strong className="text-sm font-semibold">{label}</strong>
          <Note className="mt-0.5 text-xs">{summary}</Note>
          {extra}
          {help ? (
            <details className="mt-1 text-xs">
              <summary className="inline-flex min-h-6 cursor-pointer list-none items-center text-faint underline decoration-border-strong underline-offset-3 hover:text-foreground [&::-webkit-details-marker]:hidden">{t('common.help')}</summary>
              <div className="mt-1 text-muted-foreground wrap-anywhere">{help}</div>
            </details>
          ) : null}
        </div>
        <div className="flex flex-wrap content-start items-center gap-2">{control}{actions}</div>
      </div>
      {failure ? <Problem role="alert" className="mt-2">{failure}</Problem> : null}
    </form>
  );
}

function SettingRow({ item, current, draft, saving, saved, busy, save, edit, accounts, logins, bound, tierForms }: {
  item: Setting;
  current: boolean;
  draft: Draft;
  saving: string | null;
  saved: string | null;
  busy: boolean;
  save: Save;
  edit: (key: string, field: string) => void;
  // What the Router's account and tier rows pick from: undefined while that read is on
  // its way or has failed, when there is nothing to bind.
  accounts?: (Pick<Account, 'id' | 'name' | 'tiers' | 'executor' | 'can_route'> & { reason?: string })[] | undefined;
  logins: LoginChoice[];
  // The account the tier row is about: the account row's draft, or the account saved.
  bound: string;
  tierForms?: AccountsAndMachines['tier_forms'] | undefined;
}) {
  const { locale, pack, packs, t } = useI18n();
  const hasOverride = Boolean(pack?.hasOverride);
  const label = itemTitle(item, locale, hasOverride, t);
  const help = itemHelp(item, locale, hasOverride, t);
  const resolvedEmpty = itemEmpty(item, locale, hasOverride, t);
  const localizedItem = resolvedEmpty === item.empty ? item : { ...item, empty: resolvedEmpty };
  const path = `/api/settings/${encodeURIComponent(item.key)}`;
  const field = draft.field ?? settingField(localizedItem, item.value, logins);
  const mine = saving === item.key;
  // The Router's account and tier are picked, not typed: what they offer is the empty
  // choice and what the service knows of accounts. A tier belongs to an account, so with
  // none bound, or one that has no tiers, the row has nothing to offer but empty.
  const picked = item.key === ROUTER_ACCOUNT || item.key === ROUTER_TIER;
  const held = typeof item.value === 'string' ? item.value : '';
  const localeChoiceLabel = (choice: string): string => {
    const found = packs.find((p) => p.id === choice);
    return found ? `${found.nativeName} (${found.id})` : choice;
  };
  const decl = item.tier === undefined ? undefined : tierDecl(item.tier);
  const options = picked ? routerChoices(item.key, accounts, bound, t, resolvedEmpty, held)
    : item.key === 'ui.locale' ? packs.map((p): [string, string] => [p.id, `${p.nativeName} (${p.id})`])
    : item.type === 'choice' ? (item.choices ?? []).map((choice): [string, string] => [choice, choice])
      : null;
  // Closed when there is nothing to pick from: no tier of the bound account, and nothing
  // in force either (an older name is shown so it can be seen and cleared).
  const closed = item.key === ROUTER_TIER && tiersOf(accounts, bound).length === 0 && held === '';
  const dirty = draft.field !== undefined && draft.field !== settingField(localizedItem, item.value, logins);
  const away = !sameSetting(item.value, item.default);
  // A stored value this version will not take is nowhere to be seen as the current value,
  // so it has no "away from the default" to show: it is put back by the same small button.
  const clearable = away || (item.stored && !item.overridden);
  // The tier row is the one item whose value is a name the page shows in its own words: the
  // summary and the choice say the same thing (docs/design/roles-and-tiers.md).
  const shownValue = (): string => {
    if (item.key === 'ui.locale' && typeof item.value === 'string') return localeChoiceLabel(item.value);
    const text = settingShown(localizedItem, item.value, logins);
    return item.key === ROUTER_TIER && typeof item.value === 'string' && item.value !== '' ? tierLabel(item.value) : text;
  };
  const facts = [t('set.row.current', { value: shownValue() })];
  if (away) {
    facts.push(t('set.row.default', {
      value: item.key === 'ui.locale' && typeof item.default === 'string'
        ? localeChoiceLabel(item.default)
        : settingShown(localizedItem, item.default, logins),
    }));
  }
  if (item.restart) facts.push(t('set.row.restartRequired'));
  if (item.updated_at) facts.push(`${formatTime(item.updated_at)} ${changedByText(item.updated_by ?? '')}`);
  const unit = unitLabel(item);
  return (
    <Row
      id={`setting-${item.key}`}
      label={label}
      current={current}
      summary={facts.join(' · ')}
      help={help}
      extra={
        <>
          {item.key === ROUTER_TIER && field === 'light' ? <Note className="mt-1 text-xs text-waiting-foreground">{t('set.router.operateTierWarn')}</Note> : null}
          {item.stored && !item.overridden
            ? <Note className="mt-1 text-xs text-waiting-foreground">{t('set.row.staleStoredWarn')}</Note>
            : null}
        </>
      }
      failure={draft.error}
      onSubmit={() => { if (dirty) void save(item.key, () => put<{ settings: Setting[] }>(path, { value: settingValue(localizedItem, field, logins) }), listOf); }}
      control={
        item.type === 'boolean' ? (
          <Switch
            aria-label={label}
            disabled={busy}
            checked={item.value === true}
            onCheckedChange={(on) => {
              void save(item.key, () => put<{ settings: Setting[] }>(path, { value: on }), listOf);
            }}
          />
        ) : item.key === 'quota.warnPercent' ? (() => {
          const parsedVal = Number(field);
          const warnVal = Number.isFinite(parsedVal) ? Math.min(100, Math.max(1, Math.round(parsedVal))) : Number(item.value);
          const reserveVal = Math.max(0, Math.min(99, 100 - warnVal));
          const sliderMax = Math.max(50, reserveVal);
          const reserveLabel = reserveVal === 0
            ? t('acct.slots.cockpitReserveOff')
            : t('acct.slots.cockpitReserveValue', { reserve: reserveVal });
          return (
            <div className="flex w-full min-w-[220px] flex-1 flex-col gap-1.5">
              <div className="flex items-center gap-2.5">
                <input
                  type="range"
                  aria-label={label}
                  aria-valuetext={reserveLabel}
                  min={0}
                  max={sliderMax}
                  step={5}
                  disabled={mine}
                  value={reserveVal}
                  className="tycho-range flex-1"
                  style={{
                    '--attr-min': 0,
                    '--attr-max': sliderMax,
                    '--control-value': reserveVal,
                  } as CSSProperties}
                  onChange={(event) => {
                    const nextReserve = Number(event.target.value);
                    edit(item.key, String(Math.max(1, Math.min(100, 100 - nextReserve))));
                  }}
                />
                <span className="min-w-[4.5rem] text-right font-mono text-xs font-semibold text-foreground tabular-nums">{reserveLabel}</span>
              </div>
              <div className="flex flex-wrap items-center gap-1">
                {WARN_PERCENT_PRESETS.map((preset) => {
                  const active = warnVal === preset.value;
                  return (
                    <button
                      key={preset.value}
                      type="button"
                      disabled={busy}
                      aria-pressed={active}
                      onClick={() => void save(item.key, () => put<{ settings: Setting[] }>(path, { value: preset.value }), listOf)}
                      className={cn(
                        'cursor-pointer rounded border px-2 py-0.5 text-2xs transition-colors disabled:opacity-50',
                        active
                          ? 'border-primary bg-brand-soft font-medium text-brand-foreground'
                          : 'border-border bg-background text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {t(preset.key)}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })() : item.key === 'dispatch.maxRunsPerMachine' ? (() => {
          const currentCap = Number(field === '' ? 0 : field);
          return (
            <div className="flex w-full flex-wrap items-center gap-1.5">
              <div className="inline-flex flex-wrap items-center gap-1" role="group" aria-label={label}>
                {MACHINE_CAP_PRESETS.map((cap) => {
                  const active = Number.isFinite(currentCap) && currentCap === cap;
                  return (
                    <button
                      key={cap}
                      type="button"
                      disabled={busy}
                      aria-pressed={active}
                      onClick={() => void save(item.key, () => put<{ settings: Setting[] }>(path, { value: cap }), listOf)}
                      className={cn(
                        'cursor-pointer rounded border px-2 py-0.5 text-2xs font-medium tabular-nums transition-colors disabled:opacity-50',
                        active
                          ? 'border-primary bg-brand-soft text-brand-foreground'
                          : 'border-border bg-background text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {cap === 0 ? t('set.unlimited') : cap}
                    </button>
                  );
                })}
              </div>
              <Input
                aria-label={label}
                className="w-16 tabular-nums"
                inputMode="numeric"
                value={field}
                disabled={mine}
                onChange={(event) => edit(item.key, event.target.value)}
              />
            </div>
          );
        })() : decl && item.executor ? (
          <TierRowEditor
            compact owner={label} place={TIER_IDS.indexOf(decl.id) + 1} decl={decl}
            row={{ name: decl.id, value: field, held: held !== '' }}
            editor={tierEditorOf(tierForms ?? {}, item.executor)}
            models={undefined} problem={null} disabled={busy}
            onChange={({ value }) => { if (value !== undefined) edit(item.key, value); }}
          />
        ) : options ? (
          <Select aria-label={label} wrapperClassName="min-w-24 flex-1" className="w-full" value={field} disabled={mine || closed} onChange={(event) => edit(item.key, event.target.value)}>
            {options.map(([value, shown]) => <Option key={value} value={value} disabled={item.key === ROUTER_ACCOUNT && accounts?.find(({ id }) => id === value)?.can_route === false}>{shown}</Option>)}
          </Select>
        ) : (
          // Text, not number: what cannot be read as one goes to the service as typed.
          <Input
            aria-label={label}
            className={cn('w-auto min-w-24 flex-1', PATHS.includes(item.type) && 'font-mono text-xs', isNumber(item) && 'max-w-32 tabular-nums')}
            inputMode={isNumber(item) ? 'decimal' : undefined}
            value={field}
            disabled={mine}
            onChange={(event) => edit(item.key, event.target.value)}
          />
        )
      }
      actions={
        <>
          {unit ? <span className="text-sm text-muted-foreground">{unit}</span> : null}
          {item.type === 'boolean' && mine ? <span className="text-xs text-muted-foreground">{t('set.saving')}</span> : null}
          {item.type !== 'boolean' && dirty ? (
            <>
              {/* The one send path: Enter in the box and this button are the same submit. */}
              <Button type="submit" variant="primary" disabled={busy}>{mine ? t('set.saving') : t('common.save')}</Button>
              <Button variant="ghost" disabled={mine} onClick={() => edit(item.key, settingField(localizedItem, item.value, logins))}>{t('common.revert')}</Button>
            </>
          ) : null}
          {clearable ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void save(item.key, () => del<{ settings: Setting[] }>(path), listOf)}>{t('common.resetDefault')}</Button>
          ) : null}
          {saved === item.key ? <span role="status" className="text-xs text-success-foreground">{t('common.saved')}</span> : null}
        </>
      }
    />
  );
}

// Write-only: the service never sends the Secret back. The box holds what is being
// typed and nothing else, and all that is known of the stored one is whether there is one.
function SecretRow({ current, set, draft, saving, busy, save, edit }: {
  current: boolean;
  set: boolean;
  draft: Draft;
  saving: string | null;
  busy: boolean;
  save: Save;
  edit: (key: string, field: string) => void;
}) {
  const { t } = useI18n();
  const mine = saving === SECRET;
  const typed = (draft.field ?? '') !== '';
  return (
    <Row
      id={`setting-${SECRET}`}
      current={current}
      label="Secret"
      summary={t('set.row.current', { value: set ? t('set.wecom.secretSet') : t('set.wecom.secretUnset') })}
      help={t('set.wecom.secretHelp')}
      failure={draft.error}
      control={
        <Input
          type="password"
          autoComplete="new-password"
          aria-label="Secret"
          className="w-auto min-w-24 flex-1 font-mono text-xs"
          placeholder={set ? t('set.wecom.secretPlaceholder') : ''}
          value={draft.field ?? ''}
          disabled={mine}
          onChange={(event) => edit(SECRET, event.target.value)}
        />
      }
      actions={
        typed ? (
          <>
            <Button type="submit" variant="primary" disabled={busy}>{mine ? t('set.saving') : t('common.save')}</Button>
            <Button variant="ghost" disabled={mine} onClick={() => edit(SECRET, '')}>{t('common.revert')}</Button>
          </>
        ) : null
      }
      onSubmit={() => { if (typed) void save(SECRET, () => put<{ secret_set: boolean }>('/api/wecom/secret', { secret: draft.field ?? '' }), (wecom) => ({ wecom })); }}
    />
  );
}

const routerHelp = (page: Listing, locale: string, hasOverride: boolean, t: Translate): string => {
  const names = page.settings
    .filter(({ key }) => ROUTER_START_KEYS.includes(key))
    .map((item) => itemTitle(item, locale, hasOverride, t))
    .join(t('set.listSep'));
  return t('set.router.processHelp', { names });
};

function RouterPanel({ current, page, draft, busy, save }: {
  current: boolean;
  page: Listing;
  draft: Draft;
  busy: boolean;
  save: Save;
}) {
  const { locale, pack, t } = useI18n();
  const hasOverride = Boolean(pack?.hasOverride);
  const { router: state } = page;
  const halted = Boolean(state.error || projectRouterErrors(state).length);
  // The answer is the Router's new state: restarting, and the turn it waits for if any.
  const restart = (): Promise<void> => save(
    RESTART,
    () => post<{ waiting_for_turn: string | null }>('/api/router/restart'),
    ({ waiting_for_turn: turn }, current) => ({ router: { ...current.router, restarting: true, turn } }),
  );
  return (
    <Row
      id={`setting-${RESTART}`}
      current={current}
      label={t('set.router.processLabel')}
      summary={halted && !state.restarting ? <span className="text-destructive">{routerLine(state)}</span> : <>{routerLine(state)}</>}
      help={routerHelp(page, locale, hasOverride, t)}
      failure={draft.error}
      control={<></>}
      actions={<Button type="submit" variant={halted ? 'primary' : 'secondary'} disabled={busy || state.restarting}>{t('project.routerRestart')}</Button>}
      onSubmit={() => { if (!busy && !state.restarting) void restart(); }}
    />
  );
}

// What a place on the page is found by: every item of the list, and the two rows that are
// none, each in the group it is drawn in.
interface Entry {
  key: string;
  title: string;
  help: string;
  group: string;
}

const imGroupOf = (settings: Setting[]): string | null => {
  if (settings.some((item) => item.group === IM_CHANNELS)) return IM_CHANNELS;
  if (settings.some((item) => item.group === LEGACY_WECOM)) return LEGACY_WECOM;
  return null;
};

function imTabFor(place: string | undefined, marked: string | undefined): ImChannelsTab {
  if (place === LEGACY_WECOM || marked === SECRET || marked?.startsWith('wecom.')) return 'wecom';
  if (place === LEGACY_WEIXIN || marked === 'im.weixin.setup') return 'weixin';
  if (marked === 'im.groups') return 'groups';
  return 'overview';
}

function entriesOf(page: Listing, locale: string, hasOverride: boolean, t: Translate): Entry[] {
  const groupOf = (key: string): string | undefined => page.settings.find((item) => item.key === key)?.group;
  const rows: Entry[] = page.settings.map((item) => ({
    key: item.key,
    title: itemTitle(item, locale, hasOverride, t),
    help: itemHelp(item, locale, hasOverride, t),
    group: item.group,
  }));
  const secret = groupOf('wecom.botId');
  const router = groupOf('router.cli');
  if (secret) rows.push({ key: SECRET, title: 'Secret', help: t('set.wecom.secretHelp'), group: secret });
  if (router) rows.push({ key: RESTART, title: t('set.router.processLabel'), help: routerHelp(page, locale, hasOverride, t), group: router });
  const imGroup = imGroupOf(page.settings);
  if (imGroup) {
    rows.push(
      {
        key: 'im.permissions',
        title: t('set.entry.imPermissions.title'),
        help: t('set.entry.imPermissions.help'),
        group: imGroup,
      },
      {
        key: 'im.weixin.setup',
        title: t('set.wx.sectionLabel'),
        help: t('set.entry.imWeixin.help'),
        group: imGroup,
      },
      {
        key: 'im.groups',
        title: t('set.im.tab.groups'),
        help: t('set.entry.imGroups.help'),
        group: imGroup,
      },
    );
  }
  if (page.settings.some((item) => item.group === LOGIN)) {
    rows.push({
      key: 'auth.passphrase',
      title: t('set.pass.title'),
      help: t('set.entry.passphrase.help'),
      group: LOGIN,
    });
  }
  rows.push({
    key: 'github.integration',
    title: t('set.entry.github.title'),
    help: t('set.entry.github.help'),
    group: GITHUB,
  });
  // 跨项目协作: no settings item stands for it, so it is named here for the search and the
  // group it opens, exactly as the GitHub integration is.
  rows.push({
    key: 'project.messaging',
    title: t('set.entry.projectMessaging.title'),
    help: t('set.entry.projectMessaging.help'),
    group: PROJECT_MESSAGING,
  });
  return rows;
}

const placeLink = (place: string): string => `/settings/${encodeURIComponent(place)}`;

// The groups, one page each: down the side on a wide screen, a row that slides sideways on a
// phone. It stands outside the part of the page that scrolls, so it is always in sight.
function GroupNav({ groups, current, dirtyGroups }: { groups: string[]; current: string; dirtyGroups?: ReadonlySet<string> }) {
  const { t } = useI18n();
  const box = useRef<HTMLElement>(null);
  // A link straight to a group far along the row (or down the column) finds it slid into
  // sight. Not scrollIntoView: that would move every scrolling box around it too.
  useEffect(() => {
    const view = box.current;
    const link = view?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!link || !view) return;
    const [at, around] = [link.getBoundingClientRect(), view.getBoundingClientRect()];
    if (at.left < around.left || at.right > around.right) view.scrollLeft += at.left - around.left - 16;
    if (at.top < around.top || at.bottom > around.bottom) view.scrollTop += at.top - around.top - 8;
  }, [current]);
  return (
    <nav ref={box} aria-label={t('set.navAria')} className="min-h-0 min-w-0 overflow-auto px-3 pb-2 shell:px-0 shell:pb-0">
      <ul className="flex gap-0.5 shell:flex-col">
        {groups.map((group) => {
          const isDirty = dirtyGroups?.has(group) ?? false;
          return (
            <li key={group} className="flex-none">
              <Link
                to={placeLink(group)}
                aria-current={group === current ? 'page' : undefined}
                data-dirty={isDirty ? 'true' : undefined}
                className="flex min-h-hit items-center gap-1.5 rounded-md px-2.5 text-sm whitespace-nowrap text-muted-foreground no-underline transition-colors duration-100 hover:bg-hover hover:text-foreground focus-visible:-outline-offset-2 aria-[current=page]:bg-brand-soft aria-[current=page]:font-medium aria-[current=page]:text-brand-foreground"
              >
                {displayGroup(group, t)}
                {isDirty ? (
                  <span aria-hidden="true" data-slot="dirty-dot" title={t('set.dirtyDotTitle')} className="ml-auto size-1.5 flex-none rounded-full bg-primary" />
                ) : null}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

// One box over every group: what matches by name, meaning or key, under the group it is
// in. Picking one opens its group at it.
function SettingsSearch({ entries, groups, onPick }: { entries: Entry[]; groups: string[]; onPick: (key: string) => void }) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const needle = query.trim().toLowerCase();
  const found = entries.filter((entry) => [entry.title, entry.help, entry.key].some((text) => text.toLowerCase().includes(needle)));
  return (
    <div
      className="relative"
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    >
      {/* Its own filter: cmdk's matches the value alone, and ranks. */}
      <Command shouldFilter={false} label={t('set.searchAria')}>
        <CommandInput
          aria-label={t('set.searchAria')}
          placeholder={t('set.searchPlaceholder')}
          wrapperClassName="rounded-md border border-input bg-background px-2.5 shadow-xs focus-within:border-ring focus-within:outline-[3px] focus-within:outline-ring/20"
          value={query}
          onValueChange={(next) => { setQuery(next); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onKeyDown={(event) => { if (event.key === 'Escape') setOpen(false); }}
        />
        {open && needle ? (
          <CommandList
            label={t('set.searchResultsAria')}
            className="absolute inset-x-0 top-full z-20 mt-1 min-w-64 rounded-lg bg-raised p-1 shadow-pop"
            // The box keeps the keyboard while a result is pressed.
            onMouseDown={(event) => event.preventDefault()}
          >
            <CommandEmpty>{t('set.searchEmpty', { query: query.trim() })}</CommandEmpty>
            {groups.map((group) => {
              const items = found.filter((entry) => entry.group === group);
              const groupLabel = displayGroup(group, t);
              return items.length ? (
                <CommandGroup key={group} heading={groupLabel}>
                  {items.map((entry) => (
                    <CommandItem key={entry.key} value={entry.key} className="flex-col items-start gap-0" onSelect={() => { setOpen(false); onPick(entry.key); }}>
                      <span>{entry.title}</span>
                      <span className="text-xs text-faint wrap-anywhere">{groupLabel} · <span className="font-mono">{entry.key}</span></span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null;
            })}
          </CommandList>
        ) : null}
      </Command>
    </div>
  );
}

function groupDispatchSettings(page: Listing): Listing {
  return { ...page, settings: page.settings.map((item) =>
    item.key.startsWith('dispatch.') || item.key === 'quota.warnPercent'
      ? { ...item, group: 'dispatch' }
      : item) };
}

export function SettingsPage() {
  const { locale, pack, setLocale, t } = useI18n();
  const hasOverride = Boolean(pack?.hasOverride);
  const queryClient = useQueryClient();
  // A group, or one item: a link to an item opens its group at it.
  const { place } = useParams();
  const navigate = useNavigate();
  const { data, isPending, error } = useQuery({ ...settingsQuery, select: groupDispatchSettings });
  // What the Router's account and tier rows pick from, read for those two rows alone:
  // the page is drawn from its own read and does not wait for this one, and a failure
  // here leaves them offering nothing to bind.
  const { data: accounts } = useQuery(accountsQuery);
  const { data: hostUpdate } = useQuery(hostUpdateQuery);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  // How many times a search result was picked: picking the item already marked brings it
  // into view again.
  const [picks, setPicks] = useState(0);
  // One save at a time for the whole page: each answer is then the list as the service
  // left it, and no other answer can arrive out of order to undo it.
  const change = useChange<Listing>({ mutationKey: CHANGE, queryKey: settingsQuery.queryKey });
  // A page opened at one item brings it into view once, when it first exists.
  const revealed = useRef<string | null>(null);
  const flash = useRef<number | undefined>(undefined);

  const entries = data ? entriesOf(data, locale, hasOverride, t) : [];
  const imGroup = data ? imGroupOf(data.settings) : null;
  const groups = data ? [...new Set(data.settings.map(({ group }) => group)), DEPLOYMENT] : [];
  const marked = entries.find(({ key }) => key === place)?.key;
  const legacyImPlace = imGroup !== null && (place === LEGACY_WECOM || place === LEGACY_WEIXIN || place === IM_CHANNELS);
  const legacyGatewayPlace = place === LEGACY_GATEWAY && groups.includes(GATEWAY_GROUP);
  const current = entries.find(({ key }) => key === marked)?.group
    ?? (place === GITHUB
      ? GITHUB
      : place === PROJECT_MESSAGING
        ? PROJECT_MESSAGING
        : legacyImPlace
          ? imGroup
          : legacyGatewayPlace
            ? GATEWAY_GROUP
            : place !== undefined && groups.includes(place)
              ? place
              : groups[0] ?? '');
  const reveal = marked ? `${marked}#${picks}` : null;

  useEffect(() => () => window.clearTimeout(flash.current), []);

  // Each group opens at its head. Before the item a link points at is brought into view,
  // which runs after this.
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [current]);

  useEffect(() => {
    if (!reveal) {
      revealed.current = null;
      return;
    }
    if (revealed.current === reveal) return;
    const row = document.getElementById(`setting-${marked}`);
    if (!row) return;
    revealed.current = reveal;
    row.scrollIntoView({ block: 'center' });
  }, [reveal, marked]);

  const patch = (key: string, draft: Draft): void => setDrafts((all) => ({ ...all, [key]: { ...all[key], ...draft } }));
  const edit = (key: string, field: string): void => patch(key, { field });

  const save: Save = async (key, request, taken) => {
    if (!change.free()) return;
    setSaving(key);
    patch(key, { error: undefined });
    try {
      let nextLocale: string | undefined;
      await change.send(request, (page, answer) => {
        const patchResult = taken(answer, page);
        if (key === 'ui.locale' && patchResult.settings) {
          const found = patchResult.settings.find((item) => item.key === 'ui.locale');
          if (typeof found?.value === 'string') nextLocale = found.value;
        }
        return { ...page, ...patchResult };
      });
      if (key.startsWith('tier.default.')) void queryClient.invalidateQueries({ queryKey: accountsQuery.queryKey });
      if (key === 'ui.locale') {
        if (nextLocale) setLocale(normalizeLocale(nextLocale));
        void queryClient.invalidateQueries({ queryKey: stateQuery.queryKey });
      }
      // In one step with releasing the lock: the row is never open on the old value.
      setDrafts(({ [key]: _saved, ...rest }) => rest);
      setSaved(key);
      window.clearTimeout(flash.current);
      flash.current = window.setTimeout(() => setSaved(null), SAVED_MS);
    } catch (failure) {
      patch(key, { error: messageOf(failure) });
    } finally {
      setSaving(null);
    }
  };

  const allLogins = loginChoices(accounts);
  const dirtyGroups = new Set<string>();
  for (const item of data?.settings ?? []) {
    if (item.type === 'boolean') continue;
    const draft = drafts[item.key];
    if (draft?.field !== undefined && draft.field !== settingField(item, item.value, allLogins)) {
      dirtyGroups.add(item.group);
    }
  }
  if ((drafts[SECRET]?.field ?? '') !== '') {
    const secretGroup = data?.settings.find((item) => item.key === 'wecom.botId')?.group;
    if (secretGroup) dirtyGroups.add(secretGroup);
  }
  const hasUnsavedDrafts = dirtyGroups.size > 0;

  useEffect(() => {
    if (!hasUnsavedDrafts) return undefined;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [hasUnsavedDrafts]);

  if (!data) {
    return (
      <>
        <PageBar title={t('settings.title')} />
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-5 shell:px-6">
          {error ? <Problem role="alert" className="mb-3">{error.message}</Problem> : null}
          {isPending ? <SkeletonPage /> : null}
        </div>
      </>
    );
  }

  const row = { saving, saved, busy: change.busy, save, edit, tierForms: accounts?.tier_forms };
  const all = data.settings;
  // The account the tier row is about: the account row's draft while it is being edited,
  // otherwise the account the list says is saved.
  const accountItem = all.find(({ key }) => key === ROUTER_ACCOUNT);
  const bound = drafts[ROUTER_ACCOUNT]?.field ?? (accountItem ? settingField(accountItem, accountItem.value) : '');
  const hasSlotsPolicy = Boolean(accounts?.dispatch_slots && Object.keys(accounts.dispatch_slots).length > 0);
  const rawItems = all.filter((item) => item.group === current);
  // Hide retired linear-dispatch settings when P1/P2 priority slots are active (unless directly deep-linked).
  const hiddenLegacyDispatch = hasSlotsPolicy && rawItems.some((item) => LEGACY_DISPATCH_KEYS.has(item.key));
  const items = hiddenLegacyDispatch
    ? rawItems.filter((item) => !LEGACY_DISPATCH_KEYS.has(item.key) || marked === item.key)
    : rawItems;
  const basicItems = items.filter((item) => item.advanced !== true);
  const advancedItems = items.filter((item) => item.advanced === true);
  const primaryItems = basicItems.length > 0 ? basicItems : items;
  const disclosedAdvancedItems = basicItems.length > 0 ? advancedItems : [];
  const advancedHasMarked = marked !== undefined && disclosedAdvancedItems.some((item) => item.key === marked);
  const advancedOverriddenCount = disclosedAdvancedItems.filter((item) => !sameSetting(item.value, item.default)).length;
  const has = (key: string): boolean => items.some((item) => item.key === key);
  const isImGroup = imGroup !== null && current === imGroup;
  const wecomItems = isImGroup ? items.filter((item) => !item.key.startsWith('im.')) : [];
  const wecomConfigured = Boolean(
    data.wecom.secret_set || all.some((item) => item.key === 'wecom.botId' && typeof item.value === 'string' && item.value.trim() !== ''),
  );
  const capabilityErrors = Object.fromEntries(
    Object.entries(drafts).map(([key, draft]) => [key, draft.error]),
  );
  const routerAccounts = accounts
    ? [
        ...accounts.accounts,
        ...accounts.machines.flatMap((machine) => (machine.logins ?? [])
          .filter((login) => login.configured && login.id !== null && (login.can_route || login.id === bound))
          .map((login) => ({
            id: login.id!,
            name: loginName(login),
            executor: login.executor,
            tiers: login.tiers,
            can_route: login.can_route,
            ...(login.router_reason ? { reason: login.router_reason } : {}),
          }))),
      ]
    : undefined;

  const currentHeading = displayGroup(current, t);

  return (
    <>
      <PageBar
        title={t('settings.title')}
        actions={(
          <Button
            type="button"
            size="sm"
            variant={hostUpdate?.update_available ? 'primary' : 'ghost'}
            onClick={() => setUpdatesOpen(true)}
          >
            <ArrowUpCircle className="size-3.5" aria-hidden="true" />
            <span>
              {hostUpdate?.update_available && hostUpdate.latest
                ? `${t('nav.openUpdatesBtn')} · v${hostUpdate.latest.version}`
                : t('nav.openUpdatesBtn')}
            </span>
          </Button>
        )}
      />
      <VersionUpdateDialog open={updatesOpen} onOpenChange={setUpdatesOpen} />
      {/* The search and the groups stand still and only the group's own page scrolls: down
          the side on a wide screen, across the top on a phone. */}
      <div className="flex min-h-0 flex-1 flex-col wrap-anywhere shell:flex-row">
        <div className="flex flex-none flex-col gap-2 border-b border-border pt-3 shell:w-[232px] shell:gap-3 shell:border-r shell:border-b-0 shell:p-3">
          <div className="px-3 shell:px-0">
            <SettingsSearch
              entries={entries}
              groups={[...groups, GITHUB, PROJECT_MESSAGING]}
              onPick={(key) => { setPicks((n) => n + 1); void navigate(placeLink(key)); }}
            />
          </div>
          <div className="flex min-h-0 min-w-0 items-center shell:flex-col shell:items-stretch shell:gap-2">
            <GroupNav groups={groups} current={current} dirtyGroups={dirtyGroups} />
            <nav aria-label={t('set.integrations')} className="flex flex-none items-center pr-3 pb-2 shell:flex-col shell:items-stretch shell:border-t shell:border-border shell:px-0 shell:pt-2 shell:pb-0">
              <span className="hidden px-2.5 pb-1 text-2xs font-medium tracking-wide text-faint uppercase shell:block">{t('set.integrations')}</span>
              <Link
                to={placeLink(GITHUB)}
                aria-current={current === GITHUB ? 'page' : undefined}
                className="flex min-h-hit items-center rounded-md px-2.5 text-sm whitespace-nowrap text-muted-foreground no-underline transition-colors duration-100 hover:bg-hover hover:text-foreground focus-visible:-outline-offset-2 aria-[current=page]:bg-brand-soft aria-[current=page]:font-medium aria-[current=page]:text-brand-foreground"
              >
                {GITHUB}
              </Link>
              <Link
                to={placeLink(PROJECT_MESSAGING)}
                aria-current={current === PROJECT_MESSAGING ? 'page' : undefined}
                className="flex min-h-hit items-center rounded-md px-2.5 text-sm whitespace-nowrap text-muted-foreground no-underline transition-colors duration-100 hover:bg-hover hover:text-foreground focus-visible:-outline-offset-2 aria-[current=page]:bg-brand-soft aria-[current=page]:font-medium aria-[current=page]:text-brand-foreground"
              >
                {t('set.msg.title')}
              </Link>
            </nav>
          </div>
        </div>
        <div ref={scroller} data-scroll="" className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain">
          <div className="max-w-[880px] px-4 pt-5 pb-10 shell:px-6">
            {error ? <Problem role="alert" className="mb-3">{error.message}</Problem> : null}
            {/* A save sent before the owner left and came back: no row here says it is being saved. */}
            {change.busy && saving === null ? <Note role="status" className="mb-3">{EARLIER_CHANGE}</Note> : null}
            <section aria-label={currentHeading}>
              <h2 className="text-xl font-semibold tracking-[-0.01em]">{currentHeading}</h2>
              {isImGroup ? (
                <ImChannelsPanel
                  initialTab={imTabFor(place, marked)}
                  navSeq={`${place ?? ''}#${picks}`}
                  settings={items}
                  wecomConfigured={wecomConfigured}
                  busy={change.busy}
                  saving={saving}
                  saved={saved}
                  errors={capabilityErrors}
                  onToggleCapability={(key, nextValue) => {
                    const path = `/api/settings/${encodeURIComponent(key)}`;
                    void save(key, () => put<{ settings: Setting[] }>(path, { value: nextValue }), listOf);
                  }}
                  wecomConfig={(
                    <div className="overflow-hidden rounded-xl bg-raised shadow-card">
                      {wecomItems.map((item) => (
                        <SettingRow
                          key={item.key}
                          item={item}
                          current={marked === item.key}
                          accounts={routerAccounts}
                          logins={allLogins}
                          bound={bound}
                          {...row}
                          draft={drafts[item.key] ?? {}}
                        />
                      ))}
                      {has('wecom.botId') ? (
                        <SecretRow
                          current={marked === SECRET}
                          set={data.wecom.secret_set}
                          {...row}
                          draft={drafts[SECRET] ?? {}}
                        />
                      ) : null}
                    </div>
                  )}
                />
              ) : current === GITHUB ? <GitHubSetup /> : current === PROJECT_MESSAGING ? <ProjectMessagingSettings /> : current === DEPLOYMENT ? (
                <>
                  <Note className="mt-1 mb-4">{t('set.deploymentNote')}</Note>
                  <Facts className="rounded-xl bg-raised p-4 shadow-card">
                    {data.deployment.map(({ title, value }) => <Fact key={title} label={title}><Copyable value={value} /></Fact>)}
                  </Facts>
                </>
              ) : (
                <>
                  <Note className="mt-1 mb-4">
                    {has('router.cli')
                      ? t('set.groupNoteRouter')
                      : t('set.groupNoteDefault')}
                  </Note>
                  <ConfigProposalsCard />
                  {current === 'dispatch' ? (
                    <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand-border/70 bg-brand-soft/60 px-4 py-2.5 text-xs">
                      <SlidersHorizontal className="size-3.5 text-primary" aria-hidden="true" />
                      <HashLink href="#/accounts?tab=policy" className="font-medium text-link hover:underline">
                        {t('set.legacyDispatchLink')} →
                      </HashLink>
                    </div>
                  ) : null}
                  {current === RELEASE_GROUP ? <HostUpdateCard /> : null}
                  <div className="overflow-hidden rounded-xl bg-raised shadow-card">
                    {primaryItems.map((item) => <SettingRow key={item.key} item={item} current={marked === item.key} accounts={routerAccounts} logins={allLogins} bound={bound} {...row} {...{ draft: drafts[item.key] ?? {} }} />)}
                    {has('wecom.botId') ? <SecretRow current={marked === SECRET} set={data.wecom.secret_set} {...row} {...{ draft: drafts[SECRET] ?? {} }} /> : null}
                    {has('router.cli') ? <RouterPanel current={marked === RESTART} page={data} {...row} {...{ draft: drafts[RESTART] ?? {} }} /> : null}
                  </div>
                  {disclosedAdvancedItems.length > 0 ? (
                    <details
                      key={`adv-${current}-${advancedHasMarked ? marked : 'closed'}`}
                      className="tycho-disclosure mt-4 overflow-hidden rounded-xl border border-border bg-raised shadow-card"
                      open={advancedHasMarked}
                    >
                      <summary className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm font-medium text-muted-foreground hover:bg-hover/60 hover:text-foreground">
                        <span className="flex items-center gap-2">
                          <ChevronRight className="tycho-disclosure-chevron size-4 flex-none text-faint" aria-hidden="true" />
                          <span>{t('set.advancedHeading', { count: disclosedAdvancedItems.length })}</span>
                        </span>
                        {advancedOverriddenCount > 0 ? (
                          <Badge tone="running">{t('set.advancedOverriddenCount', { count: advancedOverriddenCount })}</Badge>
                        ) : null}
                      </summary>
                      <div className="border-t border-border">
                        <p className="border-b border-border/70 bg-muted/40 px-4 py-2 text-xs text-muted-foreground">{t('set.advancedHint')}</p>
                        {disclosedAdvancedItems.map((item) => <SettingRow key={item.key} item={item} current={marked === item.key} accounts={routerAccounts} logins={allLogins} bound={bound} {...row} {...{ draft: drafts[item.key] ?? {} }} />)}
                      </div>
                    </details>
                  ) : null}
                  {current === LOGIN ? <PassphraseSetup /> : null}
                  {has('ui.locale') ? <LocalePackManager /> : null}
                </>
              )}
            </section>
          </div>
        </div>
      </div>
    </>
  );
}
