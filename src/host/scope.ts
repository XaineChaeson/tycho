import { createHash, randomBytes } from 'node:crypto'
import type { Topic } from '../contracts/api.ts'
import type { Fire, Rule } from '../modules/work.ts'
import type { ScopeRecord, Store } from '../store/store.ts'

export function hashScopeToken(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

export function mintProjectScope(store: Store, projectId: string, actor: string): string {
  const secret = randomBytes(32).toString('hex')
  store.putScope({
    tokenHash: hashScopeToken(secret),
    projectId,
    actor,
  })
  return secret
}

export function ensureTopicGrant(
  store: Store,
  grantsCache: Map<string, string>,
  topicId: string,
  projectId: string,
  nodeId: string,
): string {
  let grant = grantsCache.get(topicId)
  if (!grant || !store.getScope(hashScopeToken(grant))) {
    grant = randomBytes(32).toString('hex')
    grantsCache.set(topicId, grant)
    store.putScope({
      tokenHash: hashScopeToken(grant),
      projectId,
      topicId,
      nodeId,
    })
  }
  return grant
}

export function verifyBearerScope(store: Store, authorizationHeader: string | undefined): ScopeRecord | undefined {
  const auth = authorizationHeader ?? ''
  const raw = auth.startsWith('Bearer ') ? auth.slice(7) : ''
  if (!raw) return undefined
  return store.getScope(hashScopeToken(raw))
}

export function hasScopeHash(store: Store, tokenHash: string): boolean {
  return store.getScope(tokenHash) !== undefined
}

export function isTopicReadOnly(store: Store, topic: Topic | undefined, actor: string): boolean {
  if (actor.startsWith('readonly:')) return true
  if (!topic) return false
  if (topic.settings?.readOnly === 'true') return true
  const fire = store.listFires<Fire>(topic.project).find((f) => f.topic === topic.id)
  if (!fire) return false
  const rule = store.getRule<Rule>(fire.rule)
  return Boolean(
    rule && (rule.readOnly === true || store.getMeta<{ readOnly?: boolean }>('rule-meta', fire.rule)?.readOnly === true),
  )
}

export function hasMatchingOriginScope(
  store: Store,
  projectId: string,
  origin: { actor: string; node?: string; topic?: string; multiProject?: boolean; grant?: string },
): boolean {
  return store.listScopesByProject(origin.multiProject ? '*' : projectId).some((scope) => {
    if (origin.grant && hashScopeToken(scope.tokenHash) !== origin.grant) return false
    const scopeActor = scope.actor ?? `topic:${scope.topicId}`
    return scope.topicId === origin.topic && scope.nodeId === origin.node && scopeActor === origin.actor
  })
}

export function revokeProjectScopes(store: Store, projectId: string): void {
  store.deleteScopesByProject(projectId)
}
