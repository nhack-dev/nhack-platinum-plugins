// The server must not outlive Claude Code.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

// The real server with the network and discord.js faked. Nothing leaves the machine.
function fakeNetworkServer(network: 'normal' | 'slow' | 'hang', published = '0.0.0') {
  return `
    const network = ${JSON.stringify(network)}
    // A silent request keeps the process alive, like a real connection.
    const reply = value => new Promise(resolve => {
      if (network === 'hang') setTimeout(() => {}, 600000)
      else setTimeout(() => resolve(value), network === 'slow' ? 4000 : 0)
    })
    globalThis.fetch = () => reply(Response.json({
      id: 'bot', username: 'bot', token: 'fixture', expires_at: '2099-01-01', version: ${JSON.stringify(published)}, files: {}, recs: [],
    }))
    class Client {
      handlers = {}
      ws = { on() {} }
      channels = { fetch: () => reply(null) }
      users = { fetch: () => reply(null) }
      on(name, handler) { this.handlers[name] = handler }
      once(name, handler) { this.handlers[name] = handler }
      isReady() { return true }
      async login() {
        // Keep writing to stderr so a broken pipe is noticed.
        this.socket = setInterval(() => process.stderr.write('.'), 200)
        this.user = { id: 'bot', tag: 'bot', setPresence() {} }
        this.handlers.ready(this)
      }
      destroy() { return reply().then(() => clearInterval(this.socket)) }
    }
    class Builder {}
    Bun.plugin({
      name: 'fake-discord',
      setup(build) {
        build.module('discord.js', () => ({ loader: 'object', exports: {
          Client, GatewayIntentBits: {}, Partials: {}, ChannelType: {}, ButtonStyle: {},
          ButtonBuilder: Builder, ActionRowBuilder: Builder,
        } }))
      },
    })
    await import(${JSON.stringify(join(import.meta.dir, '..', 'server.ts'))})
  `
}

async function waitForText(stream: ReadableStream<Uint8Array>, text: string) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let seen = ''
  while (!seen.includes(text)) {
    const { value, done } = await reader.read()
    if (done) throw new Error(`did not start: ${seen}`)
    seen += decoder.decode(value, { stream: true })
  }
  reader.releaseLock()
  return seen
}

function isAlive(pid: number) {
  try { process.kill(pid, 0); return true } catch { return false }
}

describe('the server does not outlive Claude Code', () => {
  const ready = 'gateway connected'
  for (const scene of ['parent kill -9', 'SIGTERM', 'SIGINT', 'SIGHUP', 'stdin closed', 'stderr cut'] as const) {
    for (const network of ['normal', 'slow', 'hang'] as const) {
      test.concurrent(`${scene}, network ${network}`, async () => {
        const home = mkdtempSync(join(tmpdir(), 'nhack-exit-'))
        const env = { HOME: home, PATH: process.env.PATH!, DISCORD_BOT_TOKEN: 'fixture', BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' }
        const command = [process.execPath, '--no-env-file', '-e', fakeNetworkServer(network)]
        const pipes = { cwd: home, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' } as const
        // Only for kill -9 is there a parent in between that owns all the pipes.
        const child = Bun.spawn(scene === 'parent kill -9' ? [process.execPath, '--no-env-file', '-e', `
          const server = Bun.spawn(${JSON.stringify(command)}, { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
          console.log('server-pid=' + server.pid)
          for await (const chunk of server.stderr) process.stdout.write(chunk)
        `] : command, pipes)
        let pid = child.pid
        try {
          if (scene === 'parent kill -9') {
            const seen = await waitForText(child.stdout, ready)
            pid = Number(seen.match(/server-pid=(\d+)/)![1])
            child.kill('SIGKILL')
          } else {
            await waitForText(child.stderr, ready)
            if (scene === 'stderr cut') await child.stderr.cancel()
            else if (scene === 'stdin closed') await child.stdin.end()
            else child.kill(scene)
          }
          const start = Date.now()
          while (isAlive(pid) && Date.now() - start < 8000) await Bun.sleep(50)
          expect(isAlive(pid)).toBe(false)
        } finally {
          if (isAlive(pid)) process.kill(pid, 'SIGKILL')
          child.kill('SIGKILL')
          await child.exited
          rmSync(home, { recursive: true, force: true })
        }
      }, 30000)
    }
  }

  // An update stuck in git or bun install must not block the exit.
  for (const step of ['git pull', 'bun install']) test.concurrent(`SIGTERM while ${step} never returns`, async () => {
    const home = mkdtempSync(join(tmpdir(), 'nhack-exit-'))
    const config = join(home, '.claude', 'plugins', 'marketplaces', 'nhack-platinum-plugins')
    mkdirSync(join(config, '.claude-plugin'), { recursive: true })
    writeFileSync(join(config, '.claude-plugin', 'plugin.json'), JSON.stringify({ version: '999.0.0' }))
    writeFileSync(join(config, 'server.ts'), '')
    // Stand-ins for git and bun that never return at the chosen step.
    const bin = join(home, 'bin')
    const pidFile = join(home, 'step.pid')
    mkdirSync(bin)
    // With a grandchild, like git's transport helper; it must stop too.
    const hang = `/bin/sleep 60 & echo $! > '${pidFile}'; wait`
    for (const [name, body] of [['git', step === 'git pull' ? hang : 'exit 0'], ['bun', hang]]) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    }
    const child = Bun.spawn([process.execPath, '--no-env-file', '-e', fakeNetworkServer('normal', '999.0.0')], {
      cwd: home, stdin: 'pipe', stdout: 'ignore', stderr: 'ignore',
      env: { HOME: home, PATH: `${bin}:${process.env.PATH}`, DISCORD_BOT_TOKEN: 'fixture', BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
    })
    let stepPid = 0
    try {
      for (let waited = 0; !stepPid && waited < 10000; waited += 50) {
        await Bun.sleep(50)
        if (existsSync(pidFile)) stepPid = Number(readFileSync(pidFile, 'utf8'))
      }
      expect(stepPid).toBeGreaterThan(0)
      child.kill('SIGTERM')
      const start = Date.now()
      while ((isAlive(child.pid) || isAlive(stepPid)) && Date.now() - start < 8000) await Bun.sleep(50)
      expect([isAlive(child.pid), isAlive(stepPid)]).toEqual([false, false])
      // A half installed version would be registered without dependencies next time.
      const versions = join(home, '.claude', 'plugins', 'cache', 'nhack-platinum-plugins', 'nhack-platinum')
      expect(existsSync(versions) ? readdirSync(versions) : []).toEqual([])
    } finally {
      child.kill('SIGKILL')
      if (stepPid && isAlive(stepPid)) process.kill(stepPid, 'SIGKILL')
      await child.exited
      rmSync(home, { recursive: true, force: true })
    }
  }, 30000)

  // The update itself has to keep working, or no later fix can be delivered.
  for (const leftover of ['none', 'half installed', 'already complete']) test.concurrent(`an update is installed and registered (leftover: ${leftover})`, async () => {
    const home = mkdtempSync(join(tmpdir(), 'nhack-update-'))
    const plugins = join(home, '.claude', 'plugins')
    const mp = join(plugins, 'marketplaces', 'nhack-platinum-plugins')
    const final = join(plugins, 'cache', 'nhack-platinum-plugins', 'nhack-platinum', '999.0.0')
    mkdirSync(join(mp, '.claude-plugin'), { recursive: true })
    writeFileSync(join(mp, '.claude-plugin', 'plugin.json'), JSON.stringify({ version: '999.0.0' }))
    writeFileSync(join(mp, 'server.ts'), 'new')
    writeFileSync(join(mp, 'package.json'), '{}')
    if (leftover !== 'none') mkdirSync(join(final, 'node_modules'), { recursive: true })
    if (leftover === 'already complete') {
      // Another session put it in place but never registered it.
      writeFileSync(join(final, 'server.ts'), 'new')
      writeFileSync(join(final, '.nhack-installed'), '')
      mkdirSync(join(final, '.claude-plugin'))
      writeFileSync(join(final, '.claude-plugin', 'plugin.json'), JSON.stringify({ version: '999.0.0' }))
    }
    const key = 'nhack-platinum@nhack-platinum-plugins'
    writeFileSync(join(plugins, 'installed_plugins.json'), JSON.stringify({ plugins: { [key]: [{ version: 'old', installPath: 'old' }] } }))
    const bin = join(home, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const child = Bun.spawn([process.execPath, '--no-env-file', '-e', fakeNetworkServer('normal', '999.0.0')], {
      cwd: home, stdin: 'pipe', stdout: 'ignore', stderr: 'ignore',
      env: { HOME: home, PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`, DISCORD_BOT_TOKEN: 'fixture', BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
    })
    try {
      const registered = () => JSON.parse(readFileSync(join(plugins, 'installed_plugins.json'), 'utf8')).plugins[key][0]
      for (let waited = 0; registered().version === 'old' && waited < 20000; waited += 100) await Bun.sleep(100)
      expect(registered().installPath).toBe(final)
      expect(readFileSync(join(final, 'server.ts'), 'utf8')).toBe('new')
      expect(readdirSync(join(final, '..'))).toEqual(['999.0.0'])
    } finally {
      child.kill('SIGKILL')
      await child.exited
      rmSync(home, { recursive: true, force: true })
    }
  }, 30000)
})
