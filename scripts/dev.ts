import { spawn } from 'node:child_process'

/** Starts the server and the web pages for development. Both restart by themselves after a change. */
const programs = [
  ['node', '--watch', '--env-file-if-exists=.env', 'server/main.ts'],
  ['npx', 'vite'],
] as const

const children = programs.map(([command, ...args]) => {
  const child = spawn(command, args, { stdio: 'inherit' })
  child.once('exit', (code) => {
    for (const other of children) other.kill()
    process.exitCode = code ?? 0
  })
  return child
})
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    for (const child of children) child.kill(signal)
  })
}
