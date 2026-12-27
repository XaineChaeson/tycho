import { RefreshCw } from 'lucide'
import type { Context } from '../../contracts/api.ts'
import type { Operation } from '../../modules/operations/index.ts'
import { fmtDate, tr } from '../i18n.ts'
import { button, el, errorState, idChip, lozenge, modal, modalActions, type StatusTone } from '../ui.ts'

function stateText(state: string) {
  const map: Record<string, string> = {
    pending: tr('待确认'), rejected: tr('已拒绝'), running: tr('执行中'),
    completed: tr('进程已结束'), cancelled: tr('已取消'), failed: tr('未能启动'), unknown: tr('尚未收到回执'),
  }
  return map[state] ?? state
}
function stateTone(state: string, expired: boolean): StatusTone {
  if (state === 'pending') return expired ? 'neutral' : 'warning'
  if (state === 'running') return 'info'
  if (state === 'completed') return 'success'
  if (state === 'failed' || state === 'rejected') return 'danger'
  return state === 'unknown' ? 'warning' : 'neutral'
}
const codeBlock = (text: string) => el('pre', 'code-block', text)

export function mountOperations(root: HTMLElement, ctx: Context) {
  const box = el('section', 'stack')
  root.append(box)
  let closed = false, dialog: HTMLDialogElement | undefined
  const openIds = new Set<string>()

  async function load() {
    try {
      const rows = await ctx.api<Operation[]>('/api/operations?includeOutput=true')
      if (closed) return
      box.replaceChildren()
      if (!rows.length) return
      const card = el('section', 'module-card', el('div', 'module-card-head', el('h2', 'grow', tr('跨机操作')), button(tr('刷新操作'), load, RefreshCw, 'btn')))
      for (const op of rows) {
        const { action: a, origin: o, result, state } = op
        const projectName = ctx.state.projects.find((p) => p.id === op.project)?.name ?? tr('已归档项目')
        const fromLabel = o.topic ? (ctx.state.topics.find((t) => t.id === o.topic)?.name ?? tr('已关闭话题')) : tr('项目 MCP 客户端')
        const target = [a.name, a.user, a.platform].filter(Boolean).join(' · ')
        const expired = op.at < Date.now() - 900_000
        const headline = state === 'pending' && expired ? tr('已过期') : stateText(state)
        const detailsBody = () => el('section', 'stack',
          el('p', '', `${projectName} · ${fromLabel}`), el('strong', '', target),
          el('div', 'meta-row', idChip(a.machine_id, { prefix: tr('机器标识') }), el('code', '', a.cwd)),
          el('small', 'muted', a.argv ? tr('直接运行程序和参数') : a.platform === 'win32' ? tr('PowerShell 命令') : tr('sh 命令')),
          codeBlock(a.argv ? JSON.stringify(a.argv, null, 2) : (a.command ?? '')),
          a.stdin !== undefined && el('div', 'stack', el('small', 'muted', tr('标准输入')), codeBlock(JSON.stringify(a.stdin))),
          el('div', 'meta-row', el('span', 'tabular', fmtDate(op.at)), idChip(op.id, { prefix: tr('操作编号') })))
        async function decide(decision: string) {
          try { await ctx.api('/api/operations', { id: op.id, decision }); if (!closed) await load() }
          catch (e) { ctx.notice((e as Error).message) }
        }
        const row = el('details', 'record stack', el('summary', '', el('span', 'grow', `${projectName} · ${target}`), lozenge(headline, stateTone(state, expired))), detailsBody())
        row.open = openIds.has(op.id) || state === 'pending'
        row.ontoggle = () => { if (row.open) openIds.add(op.id); else openIds.delete(op.id) }
        const actions = el('div', 'row wrap')
        if (state === 'pending') {
          const askBtn = button(tr('核对并执行'), () => {
            dialog = modal(tr('仅允许此次跨机操作'), detailsBody(),
              el('p', 'module-callout warning', tr('命令以目标机器的系统用户运行，可能更改工作目录之外的文件。执行结果会返回申请方。')),
              modalActions(button(tr('允许执行一次'), () => { dialog?.close(); void decide('approve') }, undefined, 'btn primary'), button(tr('取消'), () => dialog?.close(), undefined, 'btn')))
          }, undefined, 'btn primary')
          askBtn.disabled = expired
          actions.append(button(tr('拒绝'), () => void decide('reject'), undefined, 'btn danger'), askBtn)
        }
        if (state === 'running') {
          actions.append(button(tr('停止执行'), async () => {
            try { await ctx.api('/api/operation/control', { id: op.id, action: 'cancel' }); if (!closed) await load() }
            catch (e) { ctx.notice((e as Error).message) }
          }, undefined, 'btn danger'))
        }
        if (state === 'unknown' || (state === 'running' && Date.now() - (op.decided ?? 0) > 45_000)) {
          actions.append(button(tr('查询原回执'), () => void decide('refresh'), undefined, 'btn'))
        }
        if (actions.childElementCount) row.append(actions)
        if (result?.exit_code != null) row.append(el('div', 'meta-row', lozenge(tr('退出码 {0}', result.exit_code), result.exit_code === 0 ? 'success' : 'danger')))
        if (result?.stdout) row.append(el('div', 'stack', el('small', 'muted', tr('标准输出')), codeBlock(result.stdout)))
        if (result?.stderr) row.append(el('div', 'stack', el('small', 'muted', tr('标准错误')), codeBlock(result.stderr)))
        card.append(row)
      }
      box.append(card)
    } catch (e) {
      if (!closed) box.replaceChildren(el('section', 'module-card', el('h2', '', tr('跨机操作')), errorState(e, () => void load())))
    }
  }
  void load()
  return {
    dispose: () => { closed = true; dialog?.close(); box.remove() },
    update: () => { if (!closed && !dialog?.open) void load() },
  }
}
