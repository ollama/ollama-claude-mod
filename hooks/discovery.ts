import type { EngineInterface } from 'claude-code'
import type { OllamaModel } from '../types'
import { mergeModels } from './catalog'
import { discoverModels, getConnection } from './ollama'
import type { Connection, Discovery } from './ollama'

const MAX_AGE = 5 * 60 * 1000
const RETRY_AFTER = 30 * 1000
type Cached = { at: number; discovery: Discovery }
const cached = new Map<string, Cached>()
const pending = new Map<string, Promise<Discovery>>()
// The model list the store holds for each endpoint, as far as this process knows.
const stored = new Map<string, string>()
// Endpoints a request from this process has failed to reach since its last
// success: a discovery another session saved is no evidence they are back.
const unreachable = new Set<string>()
let syncing = Promise.resolve()
let synchronized = ''
let conflicts = 0

export function invalidateStaleConnection(base: string, connected: boolean): void {
  if (cached.get(base)?.discovery.connected !== connected) cached.delete(base)
  if (connected) unreachable.delete(base)
  else unreachable.add(base)
}

function cacheKey(base: string): string {
  return `model-discovery-v1:${encodeURIComponent(base)}`
}

// When the last complete discovery of an endpoint finished, in any session.
function discoveredKey(base: string): string {
  return `model-discovery-at-v1:${encodeURIComponent(base)}`
}

function savedModels(value: unknown): OllamaModel[] {
  if (!Array.isArray(value)) return []
  return value.filter((model): model is OllamaModel => model && typeof model === 'object' &&
    typeof model.name === 'string' && model.name.trim() && typeof model.isCloud === 'boolean' && model.isDecision === false &&
    Number.isSafeInteger(model.contextLength) && model.contextLength >= 0 && Array.isArray(model.efforts) &&
    (model.defaultEffort === undefined || model.efforts.includes(model.defaultEffort)) &&
    model.efforts.every((effort: unknown) => ['off', 'on', 'low', 'medium', 'high', 'xhigh', 'max'].includes(String(effort))))
}

export async function readCachedModels($: EngineInterface, connection: Connection): Promise<OllamaModel[]> {
  return savedModels(await $.store.get(cacheKey(connection.base)).catch(() => undefined))
}

export async function loadModels($: EngineInterface, connection: Connection, force = false): Promise<Discovery> {
  const base = connection.base
  const now = await $.clock.now()
  const previous = cached.get(base)
  // A retired model or unavailable server must not restart discovery on every click.
  const maxAge = previous?.discovery.complete ? MAX_AGE : RETRY_AFTER
  if (!force && previous && now >= previous.at && now - previous.at < maxAge) return previous.discovery
  const loading = pending.get(base)
  if (loading) return loading
  const operation = (async () => {
    const before = previous?.discovery.models ?? await readCachedModels($, connection)
    if (!previous) stored.set(base, JSON.stringify(before))
    // Each new session, Desktop's /clear included, would otherwise ask Ollama
    // and ollama.com about every model again. Reuse another session's complete
    // discovery from the last few minutes.
    if (!force && !previous && before.length && !unreachable.has(base)) {
      const at = await $.store.get(discoveredKey(base)).catch(() => undefined)
      if (typeof at === 'number' && now >= at && now - at < MAX_AGE) {
        const reused: Discovery = { models: before, complete: true, connected: true }
        cached.set(base, { at, discovery: reused })
        return reused
      }
    }
    let discovery: Discovery
    try {
      discovery = await discoverModels($, connection)
      const receivedModels = discovery.connected || discovery.models.length > 0
      if (!discovery.complete) discovery.models = mergeModels(discovery.models, before)
      // Failure to save a cache must not discard a usable live catalog. Each
      // set rewrites the whole store file, so skip a list the store already holds.
      const text = JSON.stringify(discovery.models)
      if (receivedModels && stored.get(base) !== text) {
        await $.store.set(cacheKey(base), discovery.models).then(() => { stored.set(base, text) }, () => undefined)
      }
      if (discovery.complete && discovery.connected && stored.get(base) === text) {
        unreachable.delete(base)
        await $.store.set(discoveredKey(base), now).catch(() => undefined)
      }
    } catch {
      discovery = { models: before, connected: false, complete: false, connectionIssue: 'Could not load the Ollama model list. Open Settings → Advanced and refresh.' }
    }
    cached.set(base, { at: now, discovery })
    return discovery
  })()
  pending.set(base, operation)
  try { return await operation }
  finally { if (pending.get(base) === operation) pending.delete(base) }
}

export async function syncNativePicker($: EngineInterface, connection: Connection, discovery: Discovery): Promise<void> {
  if (await $.env.get('CLAUDE_CODE_ENTRYPOINT') === 'claude-desktop') return
  const input = JSON.stringify({ models: discovery.models, complete: discovery.complete })
  const identity = JSON.stringify([connection.base, input])
  // Different refreshes may finish together. Serialize their helper processes,
  // and check the saved address again before writing installation-wide rows.
  const operation = syncing.catch(() => undefined).then(async () => {
    if (synchronized === identity) return
    if ((await getConnection($)).base !== connection.base) return
    const result = await $.process.run(['node', `${$.plugin.root}/scripts/model-picker.mjs`, 'install', '--catalog-stdin'], {
      stdin: input, timeoutMs: 10000,
    })
    if (result.exitCode === 75 && ++conflicts < 3) return
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || 'Automatic /model setup failed. Check that Node 22.18 or newer is installed.')
    conflicts = 0
    synchronized = identity
  })
  syncing = operation.catch(() => undefined)
  await operation
}
