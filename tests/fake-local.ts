// Test preload: only the local fake skill server is reachable; Discord is faked.
import { Client } from 'discord.js'

const real = globalThis.fetch
;(globalThis as any).fetch = (url: any, init?: any) => {
  const u = String(url)
  if (u.startsWith('http://127.0.0.1:')) return real(url, init)
  if (u.includes('/users/@me')) return Promise.resolve(new Response('{"id":"1","username":"fake"}'))
  return Promise.resolve(new Response('{}', { status: 404 }))
}
;(Client.prototype as any).login = async () => { setInterval(() => {}, 1000); return 'fake' }
