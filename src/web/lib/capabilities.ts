import type { Control, Driver, Entry, Machine, Option, Project, Topic } from '../../contracts/api.ts'

const EFFORT_RANK = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const
export const isModelControl = (c: Control) => c.category === 'model' || c.id === 'model'
export const isEffortControl = (c: Control) =>
  c.category === 'effort' || ['effort', 'reasoning_effort', 'thinking_level'].includes(c.id)
export const isPermissionControl = (c: Control) =>
  c.category === 'permission' || c.category === 'mode' || ['mode', 'permissions', 'permission', 'approvalPolicy'].includes(c.id)
export const actualId = (c: Control) => c.actual ?? c.current

/**
 * Merge partial non-empty live controls (e.g. cold ACP `[mode]`) with same-driver fallbacks.
 * An explicit empty `incoming` array (`controls: []` from `topic.rebind`) is a hard reset marker.
 */
export function mergeLiveControls(
  incoming: ReadonlyArray<Control>,
  ...fallbacks: Array<ReadonlyArray<Control> | undefined>
): Control[] {
  if (incoming.length === 0) return []
  const out = [...incoming]
  const ensureKind = (pred: (c: Control) => boolean) => {
    const idx = out.findIndex(pred)
    if (idx >= 0 && out[idx]!.options.length > 0) return
    for (const fb of fallbacks) {
      const hit = fb?.find((c) => pred(c) && c.options.length > 0)
      if (!hit) continue
      if (idx >= 0) out[idx] = hit
      else out.push(hit)
      return
    }
  }
  ensureKind(isModelControl)
  ensureKind(isEffortControl)
  return out
}

/** Fold ordered entry history into next `liveControls`, honoring `controls: []` reset markers. */
export function foldLiveControls(
  entries: ReadonlyArray<Pick<Entry, 'type' | 'controls'>>,
  prev: ReadonlyArray<Control>,
): Control[] | null {
  let seen = false
  let reset = false
  let folded: Control[] = []
  for (const e of entries) {
    if (e.type !== 'controls' || !Array.isArray(e.controls)) continue
    seen = true
    if (e.controls.length === 0) {
      folded = []
      reset = true
    } else {
      folded = mergeLiveControls(e.controls, folded)
    }
  }
  if (!seen) return null
  if (reset || folded.length === 0) return folded
  return mergeLiveControls(folded, prev)
}

function sortEfforts(list: Option[]): Option[] {
  return [...list].sort((a, b) => {
    const ia = EFFORT_RANK.indexOf(a.id.toLowerCase() as (typeof EFFORT_RANK)[number])
    const ib = EFFORT_RANK.indexOf(b.id.toLowerCase() as (typeof EFFORT_RANK)[number])
    return ia >= 0 && ib >= 0 ? ia - ib : ia >= 0 ? -1 : ib >= 0 ? 1 : 0
  })
}

/** 3-state setting update: `undefined` = inherit (delete), `""` = explicit reset, non-empty = override. */
export function setThreeState(prev: Record<string, string>, key: string, value: string | undefined): Record<string, string> {
  const next = { ...prev }
  if (value === undefined) delete next[key]
  else next[key] = value
  return next
}

/** Remove retired Codex `untrusted` approval fallback while preserving native metadata. */
export function normalizeDriverControls(controls: Control[], driver?: Driver): Control[] {
  const isCodex = (driver?.adapter || driver?.id || '').toLowerCase().includes('codex')
  return isCodex
    ? controls.map((c) => (c.id === 'approvalPolicy' ? { ...c, options: c.options.filter((o) => o.id !== 'untrusted') } : c))
    : controls
}

export type ResolvedEfforts = { supported: boolean; options: Option[]; defaultEffort?: string }

/** Explicit `meta.efforts: []` hides effort cleanly; absent metadata falls back to effort control options. */
export function resolveModelEfforts(modelCtrl: Control | undefined, effortCtrl: Control | undefined, selectedModelId?: string): ResolvedEfforts {
  const activeId = selectedModelId || (modelCtrl ? actualId(modelCtrl) : undefined)
  const opt = activeId ? modelCtrl?.options.find((o) => o.id === activeId) : undefined
  if (opt?.meta && Array.isArray(opt.meta.efforts)) {
    return opt.meta.efforts.length ? { supported: true, options: sortEfforts(opt.meta.efforts), defaultEffort: opt.meta.defaultEffort } : { supported: false, options: [] }
  }
  return effortCtrl?.options.length ? { supported: true, options: sortEfforts(effortCtrl.options) } : { supported: false, options: [] }
}

export function effectiveEffortControl(modelCtrl: Control | undefined, effortCtrl: Control | undefined, selectedModelId?: string): Control | undefined {
  if (effortCtrl) return effortCtrl
  const resolved = resolveModelEfforts(modelCtrl, undefined, selectedModelId)
  return resolved.supported ? { id: 'effort', label: '推理强度', category: 'effort', options: resolved.options } : undefined
}

export function applyModelChange(
  current: Record<string, string>,
  modelCtrl: Control,
  effortCtrl: Control | undefined,
  nextModelId: string | undefined,
): { next: Record<string, string>; clearedEffort?: string } {
  let next = setThreeState(current, modelCtrl.id, nextModelId)
  const eff = effortCtrl ?? (Object.hasOwn(next, 'effort') ? { id: 'effort', label: '推理强度', category: 'effort', options: [] } : undefined)
  const existing = eff ? next[eff.id] : undefined
  if (!eff || existing === undefined || existing === '') return { next }
  const resolved = resolveModelEfforts(modelCtrl, effortCtrl, nextModelId)
  if (!resolved.supported || !resolved.options.some((o) => o.id === existing)) {
    next = setThreeState(next, eff.id, undefined)
    return { next, clearedEffort: existing }
  }
  return { next }
}

export function optionLabel(c: Control, id: string | undefined, allControls?: Control[]): string | undefined {
  if (id === undefined || id === '') return undefined
  const direct = c.options.find((x) => x.id === id)?.label
  if (direct) return direct
  if (allControls && isEffortControl(c)) {
    for (const m of allControls.find(isModelControl)?.options ?? []) {
      const hit = m.meta?.efforts?.find((e) => e.id === id)?.label
      if (hit) return hit
    }
  }
  return id
}

export const eligibleMachines = (project: Project, nodes: Machine[], projects: Project[]): Machine[] => {
  const parent = projects.find((x) => x.id === project.parent)
  return nodes.filter((n) => [project, parent].every((x) => !x?.machines?.length || x.machines.includes(n.id)))
}

export const matchDriver = (node: Machine | undefined, wantedId: string | undefined): Driver | undefined =>
  !node || !wantedId ? undefined : (node.drivers.find((d) => d.id === wantedId) ?? node.drivers.find((d) => d.adapter === wantedId))

export type LaunchEnv = { node?: Machine; driver?: Driver; cwd?: string }

export function resolveLaunchEnv(opts: {
  project: Project; topic?: Topic; nodes: Machine[]; projects: Project[]
  draftEnv?: { node: string; driver: string; cwd: string }; preference?: { node: string; driver: string }
}): LaunchEnv {
  const { project: p, topic: t, nodes, projects, draftEnv, preference } = opts
  if (t) {
    const node = nodes.find((n) => n.id === t.node)
    return { node, driver: matchDriver(node, t.driver), cwd: t.cwd || undefined }
  }
  const eligible = eligibleMachines(p, nodes, projects)
  const draftNode = draftEnv ? eligible.find((n) => n.id === draftEnv.node) : undefined
  const node = draftNode || eligible.find((n) => n.id === (p.node || preference?.node)) || (!p.node ? eligible.find((n) => n.online) || eligible[0] : undefined)
  if (!node) return {}
  const draftDrv = draftNode && draftEnv?.driver ? draftEnv.driver : undefined
  const wanted = draftDrv || p.driver || preference?.driver
  const driver = wanted ? matchDriver(node, wanted) || (!p.driver && !draftDrv ? node.drivers[0] : undefined) : node.drivers[0]
  const pick = (w?: string) => (w ? node.folders.find((f) => f === w || f.toLowerCase() === w.toLowerCase()) : undefined)
  return { node, driver, cwd: pick(draftNode ? draftEnv?.cwd : undefined) || pick(p.cwd) || (!p.cwd ? node.folders[0] : undefined) }
}

export type ExecutionCaption = 'saving' | 'next_turn' | 'next_launch' | 'unverified' | 'offline' | null

export function describeThreeWayState(opts: { control: Control; desired?: string; acked?: string; saving?: boolean; hostOffline?: boolean }): ExecutionCaption {
  if (opts.hostOffline && opts.desired !== opts.acked) return 'offline'
  if (opts.saving) return 'saving'
  if (opts.desired === undefined || opts.desired === '') return null
  const verified = actualId(opts.control)
  if (verified && opts.desired !== verified) return opts.control.scope === 'launch' ? 'next_launch' : 'next_turn'
  return !verified && opts.acked === opts.desired ? 'unverified' : null
}
