// server.ts must not outlive Claude Code.
import { afterEach, expect, test } from 'bun:test'
import { spawn } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const SERVER = join(import.meta.dir, '..', 'server.ts')
const PRELOAD = join(import.meta.dir, 'fake-net.ts')
const DEADLINE_MS = 8000
const pids: number[] = []

afterEach(() => {
  for (const pid of pids.splice(0)) { try { process.kill(pid, 'SIGKILL') } catch {} }
})

// signal 0 only probes. (`ps` is setuid and unavailable inside some sandboxes.)
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

async function until(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await Bun.sleep(100)
  }
  return cond()
}

// fake-claude.ts stands in for Claude Code and owns all three pipes.
async function start(net: string) {
  const work = mkdtempSync(join(tmpdir(), 'nhack-life-'))
  mkdirSync(join(work, 'home', '.claude'), { recursive: true })
  const ready = join(work, 'ready')
  const parent = spawn(process.execPath, ['run', join(import.meta.dir, 'fake-claude.ts'), PRELOAD, SERVER], {
    cwd: work,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH!, HOME: join(work, 'home'), CLAUDE_CONFIG_DIR: join(work, 'home', '.claude'),
      DISCORD_BOT_TOKEN: 'fake', MCP_SERVER_URL: 'http://127.0.0.1:9', FAKE_NET: net, READY_FILE: ready,
    },
  })
  parent.stdout!.resume()
  parent.stderr!.resume()
  pids.push(parent.pid!)
  expect(await until(() => existsSync(ready) && readFileSync(ready, 'utf8') !== '', 20000)).toBe(true)
  const pid = Number(readFileSync(ready, 'utf8'))
  pids.push(pid)
  return { pid, parent }
}

for (const net of ['ok', 'slow', 'hang']) {
  test(`SIGTERM ends the server within the deadline (network ${net})`, async () => {
    const s = await start(net)
    process.kill(s.pid, 'SIGTERM')
    expect(await until(() => !alive(s.pid), DEADLINE_MS)).toBe(true)
  }, 40000)

  test(`parent killed with -9 ends the server (network ${net})`, async () => {
    const s = await start(net)
    s.parent.kill('SIGKILL')
    expect(await until(() => !alive(s.pid), DEADLINE_MS)).toBe(true)
  }, 40000)
}

test('stdin closed while the parent is alive ends the server', async () => {
  const s = await start('hang')
  s.parent.kill('SIGUSR1')
  expect(await until(() => !alive(s.pid), DEADLINE_MS)).toBe(true)
}, 40000)

test('SIGHUP ends the server', async () => {
  const s = await start('hang')
  process.kill(s.pid, 'SIGHUP')
  expect(await until(() => !alive(s.pid), DEADLINE_MS)).toBe(true)
}, 40000)
