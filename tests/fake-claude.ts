// Test helper playing Claude Code: it owns the three pipes of the server, so
// killing this process with -9 breaks all of them, as in production.
import { spawn } from 'child_process'

const [preload, server] = process.argv.slice(2)
const child = spawn(process.execPath, ['run', '--preload', preload, server], { stdio: ['pipe', 'pipe', 'pipe'] })
child.stdout.resume()
child.stderr.resume()
process.on('SIGUSR1', () => child.stdin.end())
setInterval(() => {}, 1000)
