import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { createHost } from '../src/cli/main.ts'
import { createActionCard } from '../src/modules/action-cards.ts'
import * as proposals from '../src/modules/proposals.ts'
import { handoffToTycho, sendMail } from '../src/modules/work.ts'
import { AgentNode } from '../src/node/node.ts'
import { english, errorMessages, fmtDate, trError } from '../src/web/i18n.ts'
import { candidateAssets } from './rig.ts'

const executablePath = process.env.TYCHO_BROWSER

async function walkTs(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await walkTs(full)))
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full)
  }
  return out
}

test('static i18n hygiene: zero window.confirm(), zero hardcoded zh-CN dates, trError maps Fault codes', async () => {
  const webDir = join(import.meta.dirname, '..', 'src', 'web')
  const files = await walkTs(webDir)
  for (const file of files) {
    const src = await readFile(file, 'utf8')
    assert.doesNotMatch(src, /\b(?:window\.)?confirm\s*\(/, `Blocking confirm() found in ${file}`)
    if (!file.endsWith('i18n.ts')) {
      assert.doesNotMatch(src, /toLocaleString\(\s*['"]zh-CN['"]/, `Hardcoded zh-CN locale in ${file}`)
    }
  }
  for (const [key, val] of Object.entries(english)) {
    const cleaned = val.replace(/“(?:我想换个项目|固定当前项目)”/g, '')
    assert.doesNotMatch(cleaned, /[\u4e00-\u9fff]/, `Untranslated CJK in English dictionary for key: ${key}`)
  }
  assert.ok(Object.keys(errorMessages).length >= 20)
  assert.equal(trError('WORKSPACE_BUSY', '工作区忙', 'en'), errorMessages.WORKSPACE_BUSY)
  assert.equal(trError('VAULT_PINNED_READONLY', '只读', 'en'), errorMessages.VAULT_PINNED_READONLY)
  assert.equal(trError('WORKSPACE_BUSY', '工作区忙', 'zh-CN'), '工作区忙')
  assert.ok(fmtDate(Date.now(), 'en').length > 0)
  assert.ok(fmtDate(Date.now(), 'zh-CN').length > 0)
})

test(
  'browser English i18n across all module tabs + Maintenance drain, Action Cards, Proposal diff/revert, Handoffs, Mail reply, Imported accounts & mobile labels',
  {
    skip: executablePath ? false : 'Set TYCHO_BROWSER to the Chromium binary to run this local integration.',
    timeout: 90000,
  },
  async (t) => {
    const data = await mkdtemp(join(tmpdir(), 'tycho-i18n-m3-'))
    const cleanup: (() => Promise<void>)[] = []
    t.after(async () => {
      for (const close of cleanup.reverse()) await close()
      await rm(data, { force: true, recursive: true, maxRetries: 5 })
    })

    const workspace = join(data, 'work')
    await mkdir(workspace)

    const secret = randomUUID()
    const nodeSecret = randomUUID()
    const host = createHost({
      data: join(data, 'host'),
      secret,
      nodes: { local: nodeSecret },
      assets: await candidateAssets(),
    })
    const url = await host.listen()
    cleanup.push(() => {
      host.server.closeAllConnections()
      return host.close()
    })

    const node = new AgentNode({
      data: join(data, 'node'),
      id: 'local',
      name: 'Node Alpha',
      folders: [workspace],
      drivers: [
        {
          id: 'demo',
          command: 'fake',
          label: 'Demo Tool',
          open: async (cfg, emit) => {
            emit({ type: 'thread', thread: cfg.thread || 'th-en-1' })
            emit({
              type: 'controls',
              controls: [
                { id: 'perm', label: 'Policy', category: 'permission', actual: 'safe', options: [{ id: 'safe', label: 'Safe' }] },
                { id: 'model', label: 'Model', category: 'model', actual: 'm1', options: [{ id: 'm1', label: 'Model A' }] },
              ],
            })
            return { async send() {}, async close() {} }
          },
        },
      ],
      url,
      secret: nodeSecret,
    }).start()
    cleanup.push(() => node.close())

    for (let i = 0; i < 200; i++) {
      if (host.hub.live.has('local')) break
      await new Promise((r) => setTimeout(r, 20))
    }

    const alpha = host.hub.project({ name: 'Alpha Project', icon: 'A', node: 'local', driver: 'demo', cwd: workspace, mcp: true })
    const beta = host.hub.project({ name: 'Beta Project', icon: 'B', node: 'local', driver: 'demo', cwd: workspace, contacts: [alpha.id] })
    host.hub.project({ id: alpha.id, contacts: [beta.id] })
    host.hub.topic({ project: alpha.id, name: 'Main Chat', thread: 'th-en-1' })

    // Seed migrated legacy account metadata (read-only, no secrets)
    host.store.putImportedAccount({
      id: 'legacy-codex-1',
      name: 'Legacy Codex Account',
      adapter: 'codex',
      node: 'Node Alpha',
      updated: '2026-12-01T00:00:00Z',
      origin: 'https://api.example.com',
      api: 'openai-responses',
      models: ['gpt-5'],
      tiers: [],
    })

    // Seed Action Card, Pending Proposal (with diff), Applied Reversible Proposal, Incoming Handoff & Sealed Mail
    createActionCard(host.hub, {
      kind: 'wecom_secret_set',
      reason: 'Configure WeCom secret in console',
      project: alpha.id,
      actor: 'agent-alpha',
      origin: 'owner',
    })
    proposals.tool(host.hub, alpha, 'agent-alpha', 'owner', 'propose_config_change', {
      action_id: 'project.meta.update',
      params: { note: 'Updated English project note' },
      reason: 'Refresh project charter',
    })
    const appliedProp = proposals.tool(host.hub, alpha, 'agent-alpha', 'owner', 'propose_config_change', {
      action_id: 'project.rename',
      params: { name: 'Alpha Project Renamed' },
      reason: 'Clarify project title',
    }) as { id: string }
    await proposals.route({
      hub: host.hub,
      store: host.store,
      method: 'POST',
      url: new URL(`${url}/api/proposals`),
      body: { id: appliedProp.id, decision: 'apply' },
    } as any)
    handoffToTycho(host.hub, alpha.id, { title: 'CLI Handoff Task', summary: 'Continue verification from terminal' }, 'cli-agent')
    sendMail(host.hub, beta.id, alpha.id, 'Please review release notes')

    const browser = await chromium.launch({ executablePath, headless: true })
    cleanup.push(() => browser.close())
    const context = await browser.newContext({ viewport: { width: 1380, height: 810 } })
    await context.addInitScript(() => localStorage.setItem('tycho.language', 'en'))
    const p = await context.newPage()
    const errors: string[] = []
    p.on('pageerror', (e) => errors.push(e.message))
    p.setDefaultTimeout(8000)

    const click = async (name: string) => p.getByRole('button', { name, exact: true }).first().click()
    const wait = async (text: string) => p.getByText(text, { exact: true }).first().waitFor()
    const assertNoChinese = async (tabLabel: string) => {
      const text = await p.locator('body').innerText()
      const cleaned = text.replace(/“(?:我想换个项目|固定当前项目)”/g, '').replace(tabLabel === 'Settings:General' ? /\b中文\b|中文/g : /$^/, '')
      const hit = cleaned.match(/[\u4e00-\u9fff]+/g)
      assert.equal(hit, null, `Untranslated Chinese found on tab "${tabLabel}": ${JSON.stringify(hit)}`)
    }

    await p.goto(url)
    await wait('Connect to Tycho')
    await p.getByLabel('Connection key').fill(secret)
    await click('Connect')
    await wait('Alpha Project Renamed')

    const toneA = await p.getByTestId(`project-row-${alpha.id}`).locator('[data-tone]').getAttribute('data-tone')
    assert.match(toneA ?? '', /^[0-5]$/)

    await click('Overview')
    await wait('Recent chats')
    await assertNoChinese('Overview')

    await p.locator('#sidebar').getByRole('button', { name: /^Inbox\b/ }).click()
    await wait('Security action cards')
    await wait('Config proposals')
    await wait('Applied proposals')
    await wait('Incoming handoffs')
    await wait('Collaboration mail')
    await assertNoChinese('Inbox')

    await click('Start')
    await wait('Mark complete')
    await click('Mark complete')
    await p.getByRole('dialog').getByRole('button', { name: 'Mark complete', exact: true }).click()
    await p.getByRole('dialog').waitFor({ state: 'hidden' })

    await p.getByText('Updated English project note', { exact: false }).waitFor()
    await click('Revert')
    await p.getByRole('alertdialog', { name: 'Revert config change' }).getByRole('button', { name: 'Revert', exact: true }).click()
    await p.getByRole('alertdialog').waitFor({ state: 'hidden' })
    await wait('Alpha Project')

    await click('Attach as work')
    await click('Reply')
    const mailDlg = p.getByRole('dialog', { name: 'Reply to collaboration mail' })
    await mailDlg.getByRole('textbox').fill('Acknowledged from console')
    await mailDlg.getByRole('button', { name: 'Send reply', exact: true }).click()
    await mailDlg.waitFor({ state: 'hidden' })

    await click('Schedules')
    await wait('Run history')
    await assertNoChinese('Schedules')

    await click('Wiki')
    await wait('Connect a Git repository to organize project knowledge')
    await assertNoChinese('Global:Wiki')

    await click('Skill')
    await wait('No personal skill sources registered yet.')
    await assertNoChinese('Global:Skills')

    // Verify all global Settings Shell destinations in English
    await p.locator('#sidebar').getByRole('button', { name: /^Settings/ }).click()
    for (const [nav, marker] of [
      ['General', 'Appearance & theme'],
      ['Accounts', 'Migrated legacy accounts'],
      ['Usage', 'Last 7 days'],
      ['Nodes & harnesses', 'Nodes'],
      ['Channels', 'WeCom bot settings'],
      ['Webhooks', 'Event sources'],
      ['Security', 'Device Admissions (6-Digit)'],
      ['Maintenance', 'Operations & maintenance'],
    ] as const) {
      await click(nav)
      await p.locator('main').getByText(marker, { exact: true }).first().waitFor()
      if (nav === 'Accounts') {
        await p.getByRole('button', { name: /Migrated legacy accounts/ }).click()
        await wait('Legacy Codex Account')
      }
      await assertNoChinese(`Settings:${nav}`)
    }

    await click('Graceful drain')
    await wait('Resume service')
    await click('Resume service')
    await wait('Graceful drain')

    await click('Back to workspace')
    await p.locator('#sidebar').getByRole('button', { name: 'Alpha Project', exact: true }).click()
    for (const tab of ['Work', 'Files', 'Project knowledge', 'Project settings']) {
      await click(tab)
      await new Promise((r) => setTimeout(r, 120))
      await assertNoChinese(`Project:${tab}`)
    }

    await click('Chat')
    await p.setViewportSize({ width: 380, height: 770 })
    assert.equal(await p.locator('body').evaluate((e) => e.scrollWidth), 380)
    assert.equal(await p.getByRole('button', { name: /Node Alpha/ }).first().isVisible(), true)
    assert.equal(await p.getByRole('button', { name: /^Permissions · / }).isVisible(), true)

    assert.deepEqual(errors, [])
  },
)
