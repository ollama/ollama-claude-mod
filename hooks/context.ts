import type { EngineInterface, Hook } from 'claude-code'
import { getPreferences } from './runtime'

const PREFIX = 'ollama routing: '
const LEGACY_PREFIX = 'ollama-chat routing: '
const OFF = `${PREFIX}Off for new work; use native Claude Code models.`
// The routing note each chat was last sent by this process.
const sent = new Map<string, string>()
const NOTE = /(^|\n)ollama(?:-chat)? routing: [^\n]*/g
const SECTION = {
  id: 'ollama:routing',
  scope: 'session',
  text: [
    '# Ollama routing',
    'The ollama plugin can route this conversation and native Agent subagents to Ollama. The Agent tool still lists Claude model aliases: these choose the native startup model, not necessarily the model used after plugin routing.',
    'Use the native Agent tool normally. Omit its model argument unless a specific native model is wanted.',
  ].join('\n\n'),
} as const

async function routingNote($: EngineInterface): Promise<string> {
  try {
    const owner = await $.session.id()
    const preferences = await getPreferences($)
    if (owner !== await $.session.id()) return `${PREFIX}Settings changed with the chat; the current target is not confirmed.`
    if (!preferences.enabled) return OFF
    const model = JSON.stringify(preferences.model)
    const intent = preferences.mode === 'full'
      ? `Full; configured target ${model} for this conversation and native subagents`
      : `Subagents; this conversation stays native, configured target ${model} for native subagents`
    return `${PREFIX}${intent}. Use the native Agent tool; its model aliases select the native startup model, and omitting model inherits routing.`
  } catch {
    return `${PREFIX}Current settings could not be read; do not assume an Ollama target or successful routing.`
  }
}

export async function composeRoutingContext($: EngineInterface, e: Parameters<Hook<'prompt.compose'>>[1], next: Parameters<Hook<'prompt.compose'>>[2]) {
  const composed = await next(e)
  if (!e.tools.includes('Agent')) return composed
  return { ...composed, sections: [...composed.sections.filter(section => section.id !== SECTION.id && section.id !== 'ollama-chat:routing'), SECTION] }
}

export async function submitRoutingContext($: EngineInterface, e: Parameters<Hook<'prompt.submit'>>[1], next: Parameters<Hook<'prompt.submit'>>[2]) {
  const context = (e.context ?? []).filter(text => !text.startsWith(PREFIX) && !text.startsWith(LEGACY_PREFIX))
  const note = await routingNote($)
  // Repeating "Off" on every prompt only costs tokens. Say it once, when a
  // chat this process told about routing is switched Off; a chat that has only
  // ever been Off gets no note.
  const owner = await $.session.id().catch(() => '')
  const last = sent.get(owner)
  if (note === OFF && (last === undefined || last === OFF)) return next({ ...e, context })
  sent.set(owner, note)
  return next({ ...e, context: [...context, note] })
}

// A prompt typed during a turn is stored later. Refresh only our own note at
// that point so a setting changed while it waited is not described as current.
export async function refreshQueuedRoutingContext($: EngineInterface, e: Parameters<Hook<'session.append'>>[1], next: Parameters<Hook<'session.append'>>[2]) {
  if (e.door !== 'hook-context' || !e.message.content.some(block => typeof block.text === 'string' && /(^|\n)ollama(?:-chat)? routing: /.test(block.text))) return next(e)
  const note = await routingNote($)
  const content = e.message.content.map(block => typeof block.text === 'string' ? { ...block, text: block.text.replace(NOTE, (_, lineBreak) => `${lineBreak}${note}`) } : block)
  return next({ ...e, message: { ...e.message, content } })
}
