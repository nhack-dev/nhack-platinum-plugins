// Test preload: no real Discord or skill server is contacted.
import { Client } from 'discord.js'
import { writeFileSync } from 'fs'

const mode = process.env.FAKE_NET
let ready = false
const me = () => new Response('{"id":"1","username":"fake"}', { status: 200 })
;(globalThis as any).fetch = (url: unknown) => {
  if (ready && mode === 'hang') return new Promise(() => {})
  if (ready && mode === 'slow') return new Promise(r => setTimeout(() => r(me()), 500))
  return Promise.resolve(String(url).includes('/users/@me') ? me() : new Response('{}', { status: 404 }))
}
;(Client.prototype as any).login = async () => {
  setInterval(() => {}, 1000) // stands in for the open gateway socket
  setTimeout(() => {
    ready = true
    writeFileSync(process.env.READY_FILE!, String(process.pid))
  }, 1000)
  return 'fake'
}
