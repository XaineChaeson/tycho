import { randomUUID } from 'node:crypto'

export const uid = randomUUID

export class Fault extends Error {
  status: number
  code?: string

  constructor(message: string, status = 400, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export function ensure(ok: unknown, message: string, status = 400, code?: string): asserts ok {
  if (!ok) {
    throw new Fault(message, status, code)
  }
}

export function required(value: unknown, name = '参数', limit = 1024): string {
  ensure(
    typeof value === 'string' && value.trim() && value.length <= limit && !value.includes('\0'),
    `${name}无效`,
    400,
    'INVALID_ARGUMENT',
  )
  return value
}

export function options(value: unknown): Record<string, string> {
  if (value === undefined) return {}
  ensure(value && typeof value === 'object' && !Array.isArray(value), '选项格式错误', 400, 'INVALID_OPTIONS')
  return Object.fromEntries(
    Object.entries(value).map(([key, val]) => {
      ensure(typeof val === 'string' && val.length <= 1024, '选项取值错误', 400, 'INVALID_OPTION_VALUE')
      return [required(key, '选项名称'), val]
    }),
  )
}
