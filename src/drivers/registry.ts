import type { HarnessAdapter } from '../contracts/native.ts'
import { acpAdapter } from './acp.ts'
import { agyAdapter } from './agy.ts'
import { claudeAdapter } from './claude.ts'
import { codexAdapter } from './codex.ts'
import { dshAdapter } from './dsh.ts'

let adapters: Map<string, HarnessAdapter> | undefined

function store(): Map<string, HarnessAdapter> {
  if (!adapters) {
    adapters = new Map<string, HarnessAdapter>([
      ['codex', codexAdapter],
      ['agy', agyAdapter],
      ['acp', acpAdapter],
      ['claude', claudeAdapter],
      ['dsh', dshAdapter],
    ])
  }
  return adapters
}

export function registerAdapter(adapter: HarnessAdapter): void {
  store().set(adapter.id, adapter)
}

export function unregisterAdapter(id: string): boolean {
  return store().delete(id)
}

export function getAdapter(id: string | undefined): HarnessAdapter | undefined {
  return id ? store().get(id) : undefined
}

export function listAdapters(): HarnessAdapter[] {
  return [...store().values()]
}
