import { useMemo } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'
import { Select, type SelectOption } from './Select.tsx'

export type TimezoneSelectProps = {
  value: string
  onValueChange: (value: string) => void
  ariaLabel?: string
  placeholder?: string
  id?: string
  disabled?: boolean
  size?: 'sm' | 'md'
  className?: string
}

const COMMON_TIMEZONES = [
  'Asia/Shanghai',
  'UTC',
  'America/New_York',
  'America/Los_Angeles',
  'Europe/London',
  'Asia/Tokyo',
] as const

let cachedSupportedZones: string[] | null = null

function getSupportedTimezones(): string[] {
  if (cachedSupportedZones) return cachedSupportedZones
  try {
    const fn = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf
    const list = typeof fn === 'function' ? fn('timeZone') : []
    cachedSupportedZones = list.length > 0 ? list : [...COMMON_TIMEZONES]
  } catch {
    cachedSupportedZones = [...COMMON_TIMEZONES]
  }
  return cachedSupportedZones
}

function getBrowserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || ''
  } catch {
    return ''
  }
}

function utcOffsetHint(tz: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      timeZoneName: 'shortOffset',
    }).formatToParts(new Date())
    const offset = parts.find((p) => p.type === 'timeZoneName')?.value ?? ''
    return offset === 'GMT' ? 'UTC+0' : offset.replace(/^GMT/, 'UTC')
  } catch {
    return ''
  }
}

export function TimezoneSelect({
  value,
  onValueChange,
  ariaLabel,
  placeholder,
  id,
  disabled,
  size = 'md',
  className,
}: TimezoneSelectProps) {
  const { tr, trLabel } = useLocale()

  const options = useMemo<SelectOption[]>(() => {
    const commonGroup = trLabel('Common time zones', '常用时区')
    const allGroup = trLabel('All time zones', '全部时区')
    const localTag = trLabel('Browser local', '当前浏览器时区')
    const customTag = trLabel('Custom', '自定义')

    const browserTz = getBrowserTimezone()
    const pinned: string[] = []
    const pinnedSet = new Set<string>()
    const addPinned = (tz: string) => {
      if (!tz || pinnedSet.has(tz)) return
      pinnedSet.add(tz)
      pinned.push(tz)
    }
    for (const tz of COMMON_TIMEZONES) addPinned(tz)
    if (browserTz) addPinned(browserTz)

    const items: SelectOption[] = []
    const trimmed = value.trim()
    const allZones = getSupportedTimezones()
    const allSet = new Set(allZones)

    if (trimmed && !pinnedSet.has(trimmed) && !allSet.has(trimmed)) {
      items.push({
        value: trimmed,
        label: trimmed,
        description: customTag,
        group: commonGroup,
        mono: true,
      })
    }

    for (const tz of pinned) {
      const offset = utcOffsetHint(tz)
      const desc = [offset, tz === browserTz ? localTag : ''].filter(Boolean).join(' · ')
      items.push({
        value: tz,
        label: tz,
        description: desc || undefined,
        group: commonGroup,
        mono: true,
      })
    }

    for (const tz of allZones) {
      if (pinnedSet.has(tz)) continue
      items.push({
        value: tz,
        label: tz,
        group: allGroup,
        mono: true,
      })
    }

    return items
  }, [value, trLabel])

  return (
    <Select
      id={id}
      size={size}
      disabled={disabled}
      className={className}
      ariaLabel={ariaLabel || tr('时区')}
      placeholder={placeholder || tr('时区')}
      value={value}
      onValueChange={onValueChange}
      options={options}
      searchable
      searchPlaceholder={trLabel('Search time zones…', '搜索时区（如 Asia/Shanghai、UTC）…')}
    />
  )
}
