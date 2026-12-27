import { CircleHelp } from 'lucide'
import type { Context, Entry } from '../contracts/api.ts'
import { tr } from './i18n.ts'
import { button, el, field, icon, input, select } from './ui.ts'

type Prompt = {
  id?: string
  question: string
  header?: string
  isSecret?: boolean
  multiSelect?: boolean
  options?: { label: string; description?: string }[]
}
type Property = { type: string; enum?: string[]; title?: string; description?: string }
type Detail = { questions?: Prompt[]; requestedSchema?: { properties?: Record<string, Property>; required?: string[] } }
type Answer = string | string[] | number | boolean | Record<string, unknown> | unknown[]

let groupSeq = 0
function collect(form: HTMLFormElement, detail: Detail) {
  const readers = new Map<string, () => Answer>()
  for (const [i, p] of (detail.questions || []).entries()) {
    const key = p.id || p.question
    const headingId = 'tycho-q-group-' + (++groupSeq)
    const heading = el('div', 'choice-legend', p.question || p.header || key)
    heading.id = headingId
    const group = el('div', 'choice-group stack', heading)
    group.setAttribute('role', 'group')
    group.setAttribute('aria-labelledby', headingId)
    const values = (p.options || []).map(o => {
      const n = input(o.label)
      n.type = p.multiSelect ? 'checkbox' : 'radio'
      n.name = String(i)
      const label = el('label', 'row choice', n, el('span', '', o.label, o.description && el('small', 'muted', o.description)))
      group.append(label)
      return n
    })
    const custom = input('', values.length ? tr('或填写自己的回答') : tr('请输入回答'), !values.length)
    custom.setAttribute('aria-label', tr('补充说明或自定义回答'))
    if (p.isSecret) { custom.type = 'password'; custom.autocomplete = 'off' }
    if (!p.multiSelect) {
      custom.oninput = () => { for (const n of values) n.checked = false }
      for (const n of values) n.onchange = () => { custom.value = '' }
    }
    group.append(custom)
    form.append(group)
    readers.set(key, () => {
      const answers = values.filter(x => x.checked).map(x => x.value)
      if (custom.value) answers.push(custom.value)
      if (!answers.length) throw new Error(tr('请回答「{0}」', p.header || p.question))
      return p.multiSelect ? answers : answers[0]
    })
  }
  const schema = detail.requestedSchema
  for (const [key, p] of Object.entries(schema?.properties || {})) {
    const isJsonType = p.type === 'array' || p.type === 'object'
    let ctrl: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
    if (p.enum || p.type === 'boolean') {
      ctrl = select([['', tr('请选择')], ...(p.enum || ['true', 'false']).map((v): [string, string] => [String(v), String(v)])])
    } else if (isJsonType) {
      const area = el('textarea', 'json-field')
      area.rows = 3
      area.placeholder = p.type === 'array' ? '["item"]' : '{"key": "value"}'
      area.spellcheck = false
      ctrl = area
    } else {
      const inp = input()
      if (['number', 'integer'].includes(p.type)) {
        inp.type = 'number'
        inp.step = p.type === 'integer' ? '1' : 'any'
      }
      ctrl = inp
    }
    ctrl.required = schema?.required?.includes(key) || false
    form.append(field(p.title || key, ctrl))
    if (p.description) form.append(el('small', 'muted', p.description))
    readers.set(key, () => {
      const raw = ctrl.value.trim()
      if (!raw) return ''
      if (p.type === 'boolean') return raw === 'true'
      if (p.type === 'integer' || p.type === 'number') return Number(raw)
      if (isJsonType) {
        let parsed: unknown
        try { parsed = JSON.parse(raw) } catch { throw new Error(`${p.title || key}: ${tr('JSON 格式无效')}`) }
        if (p.type === 'array' && !Array.isArray(parsed)) throw new Error(`${p.title || key}: ${tr('JSON 格式无效')}`)
        if (p.type === 'object' && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
          throw new Error(`${p.title || key}: ${tr('JSON 格式无效')}`)
        }
        return parsed as Answer
      }
      return ctrl.value
    })
  }
  return () => Object.fromEntries(Array.from(readers, ([key, value]) => [key, value()]).filter(([, v]) => v !== ''))
}

export function question(ctx: Context, e: Entry) {
  const detail = (e.detail ?? {}) as Detail
  const form = el('form', 'request stack', el('b', 'row request-title', icon(CircleHelp), e.text || tr('原生会话请求')))
  form.onsubmit = ev => ev.preventDefault()
  if (e.detail) {
    form.append(el('details', 'disclosure', el('summary', '', tr('原生详情')), el('pre', '', JSON.stringify(e.detail, null, 2))))
  }
  const read = collect(form, detail)
  const choices = el('div', 'row choice-actions')
  const error = el('div', 'error')
  let sending = false
  const hasForm = Boolean(detail.questions?.length || Object.keys(detail.requestedSchema?.properties ?? {}).length)
  for (const option of e.options || []) {
    const isNegative = /^(cancel|deny|decline|reject|abort|dismiss|no|skip)(?:$|[_-])/i.test(option.id)
    const isPositive = /^(allow|approve|accept|confirm|ok|yes|proceed)(?:$|[_-])/i.test(option.id)
    const cls = isPositive ? 'btn primary' : isNegative ? 'btn danger' : 'btn'
    const b = button(option.label, async () => {
      if (sending) return
      try {
        const needValue = hasForm && !isNegative
        if (needValue && !form.reportValidity()) return
        const value = needValue ? read() : undefined
        sending = true
        error.textContent = ''
        choices.inert = true
        b.textContent = tr('正在提交…')
        await ctx.api('/api/respond', { topic: e.topic, request: e.request, choice: option.id, value })
        form.replaceChildren(el('small', 'muted', tr('已提交「{0}」，正在等待原生回执。', option.label)))
      } catch (err) {
        const status = (err as { status?: number })?.status
        if (status === 409) {
          form.replaceChildren(el('small', 'muted', tr('该原生请求已处理')))
          return
        }
        sending = false
        choices.inert = false
        b.textContent = option.label
        error.textContent = (err as Error).message
      }
    }, undefined, cls)
    if (option.description) b.title = option.description
    choices.append(b)
  }
  if (!e.options?.length) choices.append(el('span', 'muted', tr('请在原生会话中处理此请求。')))
  form.append(choices, error)
  return form
}
