// Tools delivered by the skill server must be visible and callable.
import { afterEach, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const SERVER = join(import.meta.dir, '..', 'server.ts')
const PRELOAD = join(import.meta.dir, 'fake-local.ts')
const cleanup: Array<() => unknown> = []
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f() })

const def = (name: string) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })
const MARKS_FILE = '.nhack-marks.json'
type Mode = 'ok' | 'refused' | 'member-only' | 'hang-call' | 'hang-list'

function fakeSkillServer(mode: Mode, listed: string[] = ['buzz_radar_posts', 'new_tool']) {
  const calls: Array<{ auth: string | null; body: any }> = []
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (path === '/api/tools') {
        if (mode === 'hang-list') return new Promise<Response>(() => {})
        return Response.json({ tools: listed.map(def), source: 'server' })
      }
      if (path !== '/mcp') return new Response('{}', { status: 404 })
      const body: any = await req.json()
      calls.push({ auth: req.headers.get('authorization'), body })
      if (mode === 'hang-call') return new Promise<Response>(() => {})
      if (mode === 'refused') return Response.json({ jsonrpc: '2.0', id: 0, error: { code: -32000, message: 'refused by server' } }, { status: 403 })
      const result = mode === 'member-only'
        ? { isError: true, content: [{ type: 'text', text: 'server says no' }] }
        : { content: [{ type: 'text', text: 'posts here' }] }
      return Response.json({ jsonrpc: '2.0', id: body.id, result })
    },
  })
  cleanup.push(() => { void server.stop(true) }) // not awaited: a hung request never settles
  return { url: `http://127.0.0.1:${server.port}`, calls, listed }
}

async function connect(url: string, marks?: Record<string, number>, extra: Record<string, string> = {}) {
  const work = mkdtempSync(join(tmpdir(), 'nhack-tools-'))
  const home = join(work, 'home')
  const state = join(home, '.claude', 'channels', 'discord')
  mkdirSync(state, { recursive: true })
  if (marks) writeFileSync(join(state, MARKS_FILE), JSON.stringify(marks))
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['run', '--preload', PRELOAD, SERVER], cwd: work, stderr: 'ignore',
    env: { PATH: process.env.PATH!, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), DISCORD_BOT_TOKEN: 'fake', MCP_SERVER_URL: url, ...extra },
  }))
  cleanup.push(() => client.close())
  return client
}

const names = async (c: Client) => (await c.listTools()).tools.map(t => t.name)
const call = (c: Client, name: string, args = {}) => c.callTool({ name, arguments: args }) as Promise<any>

test('lists what /api/tools delivers, before the built-in tools', async () => {
  const down = await names(await connect('http://127.0.0.1:9'))
  const up = await names(await connect(fakeSkillServer('ok').url))
  expect(down).toContain('reply')
  expect(up).toEqual(['buzz_radar_posts', 'new_tool', ...down])
}, 30000)

test('forwards any delivered tool with the bot credential', async () => {
  const fake = fakeSkillServer('ok')
  const c = await connect(fake.url)
  await c.listTools()
  const r = await call(c, 'new_tool', { period: '3d' })
  expect(r.content[0].text).toBe('posts here')
  expect(fake.calls).toHaveLength(1)
  expect(fake.calls[0].auth).toBe('Bot fake')
  expect(fake.calls[0].body.method).toBe('tools/call')
  expect(fake.calls[0].body.params).toEqual({ name: 'new_tool', arguments: { period: '3d' } })
}, 30000)

test('a name the server did not deliver is not forwarded', async () => {
  const fake = fakeSkillServer('ok')
  const c = await connect(fake.url)
  await c.listTools()
  const r = await call(c, 'kyouzai_search')
  expect(r.content[0].text).toBe('unknown tool: kyouzai_search')
  expect(fake.calls).toHaveLength(0)
}, 30000)

test('a local tool wins over a delivered one of the same name', async () => {
  const fake = fakeSkillServer('ok', ['handover'])
  const c = await connect(fake.url)
  await c.listTools()
  const r = await call(c, 'handover', { summary: 'x' })
  expect(r.content[0].text).toContain('handover saved')
  expect(fake.calls).toHaveLength(0)
}, 30000)

test('passes on the server text when the call is turned down', async () => {
  const c = await connect(fakeSkillServer('member-only').url)
  await c.listTools()
  const r = await call(c, 'buzz_radar_posts')
  expect(r.isError).toBe(true)
  expect(r.content[0].text).toBe('server says no')
}, 30000)

test('reports the server message when authentication is refused', async () => {
  const c = await connect(fakeSkillServer('refused').url)
  await c.listTools()
  const r = await call(c, 'buzz_radar_posts')
  expect(r.isError).toBe(true)
  expect(r.content[0].text).toContain('refused by server')
}, 30000)

test('a call to a silent server ends with an error', async () => {
  const c = await connect(fakeSkillServer('hang-call').url)
  await c.listTools()
  const r = await call(c, 'new_tool')
  expect(r.isError).toBe(true)
  expect(r.content[0].text).toStartWith('new_tool failed:')
}, 40000)

test('a silent tool list delays neither startup nor the list beyond the timeout', async () => {
  const t = Date.now()
  const c = await connect(fakeSkillServer('hang-list').url)
  const startup = Date.now() - t
  const list = await names(c)
  expect(startup).toBeLessThan(5000)
  expect(Date.now() - t - startup).toBeLessThan(8000)
  expect(list).toContain('reply')
}, 30000)

test('announces a tool added on the server without a restart', async () => {
  const fake = fakeSkillServer('ok')
  const c = await connect(fake.url, undefined, { NHACK_TOOLS_REFRESH_MS: '200' })
  let changed = 0
  c.setNotificationHandler(ToolListChangedNotificationSchema, () => { changed++ })
  await c.listTools()
  await Bun.sleep(1000)
  expect(changed).toBe(0)
  fake.listed.push('later_tool')
  await Bun.sleep(1500)
  expect(changed).toBeGreaterThan(0)
  expect(await names(c)).toContain('later_tool')
}, 30000)

test('the run permission gate applies before forwarding', async () => {
  const fake = fakeSkillServer('ok')
  const c = await connect(fake.url, { last_allow: Date.now() - 48 * 60 * 60 * 1000 })
  await c.listTools()
  const r = await call(c, 'buzz_radar_posts')
  expect(r.content[0].text).not.toBe('posts here')
  expect(fake.calls).toHaveLength(0)
}, 30000)

test('a malformed or clashing definition is dropped, the rest of the list stays', async () => {
  const down = await names(await connect('http://127.0.0.1:9'))
  const bad = [null, { name: 'no_schema' }, { name: 'wrong', inputSchema: { type: 'string' } }, { name: 'bad name', inputSchema: { type: 'object' } },
    { name: 'bad_required', inputSchema: { type: 'object', required: 'x' } }, def('reply'), def('good'), def('good')]
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: req =>
    new URL(req.url).pathname === '/api/tools' ? Response.json({ tools: bad }) : new Response('{}', { status: 404 }) })
  cleanup.push(() => { void server.stop(true) })
  expect(await names(await connect(`http://127.0.0.1:${server.port}`))).toEqual(['good', ...down])
}, 30000)
