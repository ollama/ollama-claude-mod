import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { configure } from './model-picker.mjs'

async function fixture(t, settings) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ollama-picker-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const settingsPath = path.join(directory, 'settings.json')
  const catalogFile = path.join(directory, 'catalog.json')
  if (settings !== undefined) await fs.writeFile(settingsPath, JSON.stringify(settings))
  await fs.writeFile(catalogFile, JSON.stringify([{ name: 'test-model', isCloud: false, isDecision: false }]))
  return { settingsPath, catalogFile, directory, read: async () => JSON.parse(await fs.readFile(settingsPath, 'utf8')) }
}
const row = { model: 'test-model', label: 'Ollama · Test Model', description: 'Local Ollama' }

test('startup replaces only an Ollama launch default and preserves picker, preferences, and native choices', async t => {
  const initial = { model: 'test-model', effortLevel: 'high', modelPicker: { options: [row] }, pluginConfigs: { ollama: { options: { modelCatalog: 'saved' } } } }
  const f = await fixture(t, initial)
  await configure({ ...f, mode: 'startup', nativeModel: 'opus' })
  assert.deepEqual(await f.read(), { ...initial, model: 'opus' })
  await configure({ ...f, mode: 'startup', nativeModel: 'sonnet' })
  assert.equal((await f.read()).model, 'opus')
  await fs.writeFile(f.settingsPath, JSON.stringify(initial))
  await configure({ ...f, mode: 'startup', nativeModel: 'default' })
  const { model, ...withoutModel } = initial
  assert.deepEqual(await f.read(), withoutModel)
})

test('startup recognizes a bare local tag and refuses its alias as a native replacement', async t => {
  const f = await fixture(t, { model: 'inkling-2-mini' })
  const catalog = [{ name: 'inkling-2-mini:latest', isCloud: false, isDecision: false }]
  await configure({ ...f, mode: 'startup', catalog, nativeModel: 'inkling-2-mini:latest' })
  assert.equal((await f.read()).model, 'inkling-2-mini')
  await configure({ ...f, mode: 'startup', catalog, nativeModel: 'claude-opus-5-5' })
  assert.equal((await f.read()).model, 'claude-opus-5-5')
})

test('install is idempotent and remove preserves existing rows and settings', async t => {
  const initial = { model: 'opus', permissions: { allow: ['Read'] }, modelPicker: { options: [{ model: 'existing', label: 'Mine' }], replaceBuiltInOptions: true } }
  const f = await fixture(t, initial)
  assert.equal((await configure(f)).count, 1)
  const installed = await fs.readFile(f.settingsPath, 'utf8')
  assert.deepEqual(await f.read(), { ...initial, modelPicker: { ...initial.modelPicker, options: [...initial.modelPicker.options, row] } })
  assert.equal((await configure(f)).count, 0)
  assert.equal(await fs.readFile(f.settingsPath, 'utf8'), installed)
  await configure({ ...f, mode: 'remove' })
  assert.deepEqual(await f.read(), initial)
  await configure({ ...f, mode: 'remove' })
  assert.deepEqual(await f.read(), initial)
})

test('refresh removes stale owned rows and removal preserves user edits', async t => {
  const f = await fixture(t, {})
  await configure(f)
  await fs.writeFile(f.catalogFile, JSON.stringify([{ name: 'next-model', isCloud: true, isDecision: false }]))
  await configure(f)
  assert.deepEqual((await f.read()).modelPicker.options, [{ model: 'next-model', label: 'Ollama · Next Model · Cloud', description: 'Ollama Cloud' }])
  const edited = await f.read()
  edited.modelPicker.options[0].label = 'My renamed model'
  edited.modelPicker.options.push({ model: 'custom', label: 'Keep' })
  await fs.writeFile(f.settingsPath, JSON.stringify(edited))
  await configure({ ...f, mode: 'remove' })
  assert.deepEqual(await f.read(), edited)
})

test('partial refresh adds new rows without deleting previously discovered models', async t => {
  const f = await fixture(t, { model: 'opus', modelPicker: { options: [{ model: 'custom', label: 'Mine' }] } })
  await configure(f)
  const models = [{ name: 'new-model', isCloud: true, isDecision: false }]
  await configure({ ...f, catalog: { models, complete: false } })
  assert.deepEqual((await f.read()).modelPicker.options.map(row => row.model), ['custom', 'new-model', 'test-model'])
  await configure({ ...f, catalog: { models: [], complete: false } })
  assert.deepEqual((await f.read()).modelPicker.options.map(row => row.model), ['custom', 'new-model', 'test-model'])
  await configure({ ...f, catalog: { models, complete: true } })
  assert.deepEqual((await f.read()).modelPicker.options.map(row => row.model), ['custom', 'new-model'])
  assert.equal((await f.read()).model, 'opus')
})

test('cloud context windows reach Claude at startup without replacing user values', async t => {
  const initial = { model: 'opus', modelSettings: { 'mine:cloud': { autoCompactWindow: 200000 }, 'kimi:cloud': { effortLevel: 'high' } } }
  const f = await fixture(t, initial)
  const cloud = (name, contextLength) => ({ name, isCloud: true, isDecision: false, contextLength })
  const models = [cloud('kimi:cloud', 1048576), cloud('gpt:cloud', 131072), cloud('small:cloud', 65536), cloud('mine:cloud', 1048576),
    { name: 'local', isCloud: false, isDecision: false, contextLength: 262144 }]
  await configure({ ...f, catalog: { models, complete: true } })
  assert.deepEqual((await f.read()).modelSettings, {
    'mine:cloud': { autoCompactWindow: 200000 },
    'kimi:cloud': { effortLevel: 'high', autoCompactWindow: 1000000 },
    'gpt:cloud': { autoCompactWindow: 131072 },
  })
  const installed = await fs.readFile(f.settingsPath, 'utf8')
  await configure({ ...f, catalog: { models, complete: true } })
  assert.equal(await fs.readFile(f.settingsPath, 'utf8'), installed)

  const edited = await f.read()
  edited.modelSettings['kimi:cloud'].autoCompactWindow = 500000
  await fs.writeFile(f.settingsPath, JSON.stringify(edited))
  const grown = models.map(model => model.name === 'gpt:cloud' ? { ...model, contextLength: 262144 } : model)
  await configure({ ...f, catalog: { models: grown, complete: true } })
  assert.equal((await f.read()).modelSettings['kimi:cloud'].autoCompactWindow, 500000)
  assert.equal((await f.read()).modelSettings['gpt:cloud'].autoCompactWindow, 262144)

  const withoutGpt = grown.filter(model => model.name !== 'gpt:cloud')
  await configure({ ...f, catalog: { models: withoutGpt, complete: false } })
  assert.equal((await f.read()).modelSettings['gpt:cloud'].autoCompactWindow, 262144)
  await configure({ ...f, catalog: { models: withoutGpt, complete: true } })
  assert.equal((await f.read()).modelSettings['gpt:cloud'], undefined)

  await configure({ ...f, mode: 'remove' })
  assert.deepEqual((await f.read()).modelSettings, { ...initial.modelSettings, 'kimi:cloud': { effortLevel: 'high', autoCompactWindow: 500000 } })
})

test('removal drops only the context windows the picker added', async t => {
  const f = await fixture(t, { model: 'opus' })
  await configure({ ...f, catalog: { models: [{ name: 'kimi:cloud', isCloud: true, isDecision: false, contextLength: 1048576 }], complete: true } })
  assert.deepEqual((await f.read()).modelSettings, { 'kimi:cloud': { autoCompactWindow: 1000000 } })
  await configure({ ...f, mode: 'remove' })
  assert.deepEqual(await f.read(), { model: 'opus' })
})

test('the packaged stdin entrypoint uses the shared catalog and returns a retryable lock status', async t => {
  const f = await fixture(t, { model: 'opus' })
  const catalog = JSON.stringify({ models: [{ name: 'shared', isCloud: false, isDecision: false }], complete: true })
  const script = fileURLToPath(new URL('./model-picker.mjs', import.meta.url))
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, 'install', '--catalog-stdin'], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: f.directory, OLLAMA_HOST: 'http://unreachable.invalid' }, stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stderr }))
    child.stdin.end(catalog)
  })
  assert.deepEqual(await run(), { code: 0, stderr: '' })
  assert.deepEqual((await f.read()).modelPicker.options.map(row => row.model), ['shared'])
  await fs.writeFile(`${f.settingsPath}.ollama-model-picker.json.lock`, '')
  assert.equal((await run()).code, 75)
  assert.equal((await f.read()).model, 'opus')
})

test('malformed settings and ownership records are never overwritten', async t => {
  const f = await fixture(t, {})
  await fs.writeFile(f.settingsPath, '{invalid')
  await assert.rejects(configure(f), /not valid JSON/)
  assert.equal(await fs.readFile(f.settingsPath, 'utf8'), '{invalid')
  await fs.writeFile(f.settingsPath, '{}')
  await fs.writeFile(`${f.settingsPath}.ollama-model-picker.json`, '{"version":2,"rows":[]}')
  await assert.rejects(configure(f), /ownership record is malformed/)
  assert.equal(await fs.readFile(f.settingsPath, 'utf8'), '{}')
})

test('setup refuses a conflicting setup lock and leaves a symlink alone', async t => {
  const f = await fixture(t, { model: 'opus' })
  const original = await fs.readFile(f.settingsPath, 'utf8')
  await fs.writeFile(`${f.settingsPath}.ollama-model-picker.json.lock`, '')
  await assert.rejects(configure(f), /Another picker setup/)
  assert.equal(await fs.readFile(f.settingsPath, 'utf8'), original)
  await fs.unlink(`${f.settingsPath}.ollama-model-picker.json.lock`)
  const link = path.join(f.directory, 'linked.json')
  await fs.symlink(f.settingsPath, link)
  await assert.rejects(configure({ ...f, settingsPath: link }), /symlinks are left unchanged/)
  assert.equal((await fs.lstat(link)).isSymbolicLink(), true)
})

test('an editor change during preparation is preserved as a conflict', async t => {
  const f = await fixture(t, { model: 'opus' })
  const write = fs.writeFile
  let changed = false
  fs.writeFile = async (file, ...args) => {
    await write(file, ...args)
    if (!changed && String(file).endsWith('.tmp')) {
      changed = true
      await write(f.settingsPath, '{"model":"edited"}')
    }
  }
  try { await assert.rejects(configure(f), /Settings changed during setup/) }
  finally { fs.writeFile = write }
  assert.deepEqual(await f.read(), { model: 'edited' })
})

test('a failed settings rename retains ownership intent and can be retried', async t => {
  const f = await fixture(t, {})
  const rename = fs.rename
  fs.rename = async (from, to) => {
    if (to === f.settingsPath) throw new Error('Simulated settings rename failure')
    return rename(from, to)
  }
  try { await assert.rejects(configure(f), /Simulated settings rename failure/) }
  finally { fs.rename = rename }
  assert.deepEqual(await f.read(), {})
  assert.deepEqual(JSON.parse(await fs.readFile(`${f.settingsPath}.ollama-model-picker.json`, 'utf8')).rows, [row])
  await configure(f)
  await configure({ ...f, mode: 'remove' })
  assert.deepEqual(await f.read(), {})
})

test('a settings file created after the final snapshot is not overwritten', async t => {
  const f = await fixture(t)
  const link = fs.link
  fs.link = async (from, to) => {
    if (to === f.settingsPath) await fs.writeFile(to, '{"model":"created-by-editor"}')
    return link(from, to)
  }
  try { await assert.rejects(configure(f), { code: 'EEXIST' }) }
  finally { fs.link = link }
  assert.deepEqual(await f.read(), { model: 'created-by-editor' })
  await configure(f)
  assert.equal((await f.read()).model, 'created-by-editor')
})

test('live discovery merges the public cloud catalog with tool-capable local models', async t => {
  const originalFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (url, init) => url === 'https://ollama.com/api/tags'
    ? Promise.resolve(new Response(JSON.stringify({ models: [{ name: 'cloud-model', capabilities: ['tools'] }, { name: 'text-cloud', capabilities: ['completion'] }] })))
    : originalFetch(url, init))
  const server = http.createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    response.setHeader('content-type', 'application/json')
    if (request.url === '/api/tags') response.end(JSON.stringify({ models: [{ name: 'tools' }, { name: 'text' }, { name: 'decision' }] }))
    else {
      const name = JSON.parse(body).model
      response.end(JSON.stringify({ capabilities: name === 'tools' ? ['tools'] : name === 'decision' ? ['tools', 'decision'] : ['completion'] }))
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const f = await fixture(t, {})
  await configure({ settingsPath: f.settingsPath, url: `127.0.0.1:${server.address().port}` })
  assert.deepEqual((await f.read()).modelPicker.options, [
    { model: 'cloud-model:cloud', label: 'Ollama · Cloud Model · Cloud', description: 'Ollama Cloud' },
    { model: 'tools', label: 'Ollama · Tools', description: 'Local Ollama' },
  ])
})


test('friendly owned rows migrate while custom labels and native positions remain intact', async t => {
  const old = { model: 'kimi-k3.1-pro:cloud', label: 'Ollama · kimi-k3.1-pro:cloud', description: 'Ollama Cloud' }
  const custom = { model: 'glm-5.3:latest-cloud', label: 'My worker' }
  const native = { model: 'opus', label: 'Claude Opus' }
  const f = await fixture(t, { model: custom.model, modelPicker: { options: [native, old, custom] } })
  await fs.writeFile(`${f.settingsPath}.ollama-model-picker.json`, JSON.stringify({ version: 1, createdPicker: false, rows: [old] }))
  const names = ['glm-5.3:cloud', 'glm-5.3:latest-cloud', 'kimi-k3.1-pro:cloud', 'deepseek-v4.1-flash:cloud', 'kimi-k3.1:cloud', 'glm-5.3:q4']
  await configure({ ...f, catalog: { models: names.map(name => ({ name, isCloud: name.endsWith('cloud'), isDecision: false })), complete: true } })
  const settings = await f.read()
  assert.deepEqual(settings.modelPicker.options[0], native)
  assert.deepEqual(settings.modelPicker.options[2], custom)
  assert.deepEqual(settings.modelPicker.options[1], { ...old, label: 'Ollama · Kimi K3.1 Pro · Cloud · Recommended' })
  assert.equal(settings.model, custom.model)
  assert.deepEqual(settings.modelPicker.options.map(row => row.model), ['opus', 'kimi-k3.1-pro:cloud', 'glm-5.3:latest-cloud', 'deepseek-v4.1-flash:cloud', 'glm-5.3:cloud', 'glm-5.3:q4', 'kimi-k3.1:cloud'])
  await configure({ ...f, mode: 'remove' })
  assert.deepEqual((await f.read()).modelPicker.options, [native, custom])
})
