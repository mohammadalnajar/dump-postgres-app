import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { loadConfig } from './config.ts'
import { AppError } from './lib/errors.ts'
import { setLogLevel } from './lib/log.ts'
import { inContainer } from './lib/system.ts'
import { decryptStream } from './pg/encryption.ts'
import { Toolbox } from './pg/tools.ts'
import { createServices } from './services.ts'

const HELP = `Usage: ${inContainer ? 'node server/cli.ts' : 'npm run admin --'} <command>

  reset-password            Choose a new password, switch off two-factor sign-in, and sign out everywhere
  decrypt <file> <target>   Decrypt an encrypted backup with the keys of this installation
`

/** Reads an answer without showing it. Also works when the answer is piped in. */
async function askSecret(question: string): Promise<string> {
  process.stderr.write(question)
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() })
  const input = createInterface({ input: process.stdin, output: silent, terminal: process.stdin.isTTY })
  try {
    return await input.question('')
  } finally {
    input.close()
    process.stderr.write('\n')
  }
}

async function main([command, ...args]: string[]): Promise<void> {
  const open = () => createServices(loadConfig(), new Toolbox([]))
  if (command === 'reset-password') {
    const { accounts, audit, db, sessions, throttle } = await open()
    const user = accounts.first()
    if (!user) throw new Error('There is no account yet. Start the app and create it in the browser.')
    await accounts.setPassword(user, await askSecret(`New password for ${user.username}: `))
    accounts.disableTotp(user)
    sessions.removeOthers(user.id, null)
    // Whoever forgot a password has tried a few, and would still be locked out for a while.
    throttle.clearAll()
    audit.add({ actor: 'command line', action: 'password.reset', target: user.username })
    db.close()
    console.log(`The password of ${user.username} was changed, and two-factor sign-in is off.`)
  } else if (command === 'decrypt') {
    const [from, to] = args
    if (!from || !to) throw new Error('Say which file to decrypt and where to write the result.')
    if (existsSync(to)) throw new Error(`${to} already exists.`)
    const { db, settings } = await open()
    await pipeline(
      await decryptStream(createReadStream(from), settings.identities()),
      createWriteStream(to, { flags: 'wx', mode: 0o600 }),
    )
    db.close()
    console.log(`Wrote ${to}`)
  } else {
    console.log(HELP)
    if (command) process.exitCode = 1
  }
}

process.umask(0o077)
setLogLevel('warn')
try {
  await main(process.argv.slice(2))
} catch (error) {
  console.error((error as Error).message)
  if (error instanceof AppError && error.hint) console.error(error.hint)
  process.exitCode = 1
}
