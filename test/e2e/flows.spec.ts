import { readFileSync } from 'node:fs'
import type { Page } from '@playwright/test'
import { currentStep, totpCode } from '../../server/lib/totp.ts'
import { DEFAULT_DUMP_OPTIONS } from '../../shared/options.ts'
import { startStorage, startWebReceiver } from '../helpers/receivers.ts'
import { addDatabase, expect, looksRight, ready, test, USER } from './fixtures.ts'

const heading = (page: Page) => page.getByRole('heading', { level: 1 })
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true })
const link = (page: Page, name: string | RegExp) => page.getByRole('link', { name, exact: true })
const status = (page: Page) => page.getByRole('main').getByRole('status').first()

/** The bytes of what a click downloads. */
async function download(page: Page, press: () => Promise<void>) {
  const [file] = await Promise.all([page.waitForEvent('download'), press()])
  return { name: file.suggestedFilename(), bytes: readFileSync(await file.path()) }
}

test('from an empty server to a restored backup', async ({ page, empty }) => {
  await page.goto(empty.url)
  await expect(heading(page)).toHaveText('Create your account')

  // Every mistake is explained at its own field, and the first one gets the focus.
  await page.getByLabel('Setup code').fill('wrong')
  await page.getByLabel('Password', { exact: true }).fill('short')
  await button(page, 'Create account').click()
  await expect(page.getByLabel('Password', { exact: true })).toHaveAttribute('aria-invalid', 'true')
  await expect(page.getByLabel('Password', { exact: true })).toHaveAccessibleDescription(/at least 12/i)
  await looksRight(page, 'setup with a mistake')
  await page.getByLabel('Password', { exact: true }).fill(USER.password)
  await button(page, 'Create account').click()
  await expect(page.getByLabel('Setup code')).toHaveAttribute('aria-invalid', 'true')
  await expect(page.getByLabel('Setup code')).toBeFocused()
  await page.getByLabel('Setup code').fill(empty.code)
  await page.getByLabel('Username').fill(USER.username)
  await button(page, 'Create account').click()

  await expect(heading(page)).toHaveText('Add your first database')
  const { host, port, dbname, username, password } = empty.target
  const address = (at: number) => `postgres://${username}:${password}@${host}:${at}/${dbname}`

  // A connection that does not work is found before it is saved.
  await page.getByLabel('Connection string').fill(address(1))
  await expect(page.getByLabel('Host')).toHaveValue(host)
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue(password)
  await expect(page.getByLabel('Connection string')).toHaveValue('')
  // Typed by hand, it is only read when it is finished.
  await page.getByLabel('Connection string').pressSequentially('postgres://me@db/shop')
  await expect(page.getByLabel('Host')).toHaveValue(host)
  await page.keyboard.press('Enter')
  await expect(page.getByLabel('Host')).toHaveValue('db')
  await expect(page.getByText('there was no password in it')).toBeVisible()
  await page.getByLabel('Connection string').fill(address(1))
  await button(page, 'Connect and save').click()
  await expect(page.getByRole('alert')).toContainText(`Nothing accepts connections at ${host}:1.`)
  await expect(button(page, 'Save without a connection')).toBeVisible()
  await looksRight(page, 'no connection')
  await page.getByLabel('Port').fill(String(port))
  await page.getByLabel('Name').fill('Things')
  await button(page, 'Connect and save').click()

  // The name of a schedule follows what it does.
  await expect(heading(page)).toHaveText('When should it be backed up?')
  await expect(page.getByLabel('Name')).toHaveValue('Every night')
  await page.getByLabel('How often').selectOption({ label: 'Every week' })
  await expect(page.getByLabel('Name')).toHaveValue('Every week')
  await page.getByRole('checkbox', { name: 'Friday' }).check()
  await expect(page.getByText('Next backups').locator('..').getByRole('listitem')).toHaveCount(3)
  await expect(page.getByText('Next backups').locator('..')).toContainText('Fri')
  await expect(page.getByLabel('Restore it as a test')).toBeChecked()
  await looksRight(page, 'first schedule')
  await button(page, 'Switch on').click()

  await expect(heading(page)).toHaveText('Backup of Things')
  await expect(status(page)).toHaveText('Done')
  await expect(page.getByText('Restoring it worked.').first()).toBeVisible()
  await link(page, 'Show the backup').click()

  await expect(page.getByText('Restore tested')).toBeVisible()
  const file = await download(page, () => link(page, 'Download').click())
  expect(file.name).toMatch(/\.dump$/)
  expect(file.bytes.subarray(0, 5).toString()).toBe('PGDMP')

  // By hand, the server has to be new enough too: an older one gives hundreds of errors.
  await page.getByText('Restore it by hand, without this app').click()
  await expect(page.getByText(/on a server with PostgreSQL \d+ or newer\. Then run this/)).toBeVisible()
  await looksRight(page, 'restore by hand')

  // Into a new database, which leaves everything else alone.
  await link(page, 'Restore').click()
  await page.getByLabel('Name of the new database').fill(`${dbname}_again`)
  await button(page, 'Restore').click()
  await expect(heading(page)).toHaveText(/^Restore into /)
  await expect(status(page)).toHaveText('Done')
  await expect(page.getByText(`${dbname}_again`).first()).toBeVisible()

  // Replacing needs the name of the database, and makes a backup first.
  await page.goBack()
  await page.getByText('Replace an existing database').click()
  await button(page, `Replace ${dbname}`).click()
  await expect(page.getByLabel(`Type ${dbname} to confirm`)).toHaveAttribute('aria-invalid', 'true')
  await looksRight(page, 'replace without a confirmation')
  await page.getByLabel(`Type ${dbname} to confirm`).fill(dbname)
  await button(page, `Replace ${dbname}`).click()
  await expect(heading(page)).toHaveText(/^Restore into /)
  await expect(status(page)).toHaveText('Done')

  await link(page, 'Overview').click()
  await expect(heading(page)).toHaveText('Things is protected')
})

test('a backup of a part says so, before anything is lost', async ({ page, fresh }) => {
  const { id } = await addDatabase(fresh)
  const { dbname } = fresh.target
  await page.goto(`${fresh.url}/databases/${id}`)

  // Only the rows: there is nothing to test them in, and they go into tables that exist.
  await button(page, 'Back up now').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText('What is in the backup').click()
  await dialog.getByLabel('Contents').selectOption({ label: 'Only the rows, no tables' })
  await expect(dialog.getByLabel('Contents')).toHaveAccessibleDescription(/the same tables/)
  await expect(dialog.getByLabel('Restore it as a test')).toBeDisabled()
  await looksRight(page, 'a backup of only the rows')
  await dialog.getByRole('button', { name: 'Start backup' }).click()
  await expect(status(page)).toHaveText('Done')
  await link(page, 'Show the backup').click()
  await expect(page.getByText('1 row. Only the rows, no tables')).toBeVisible()
  await expect(button(page, 'Check the file again')).toBeVisible()
  await link(page, 'Restore').click()
  await expect(page.getByText('This backup has only rows, no tables')).toBeVisible()
  await button(page, `Add the rows to ${dbname}`).click()
  await expect(page.getByLabel(`Type ${dbname} to confirm`)).toHaveAttribute('aria-invalid', 'true')
  await looksRight(page, 'adding rows without a confirmation')
  await page.getByLabel(`Type ${dbname} to confirm`).fill(dbname)
  await button(page, `Add the rows to ${dbname}`).click()
  await expect(status(page)).toHaveText('Done')
  await expect(page.getByText(`Added 1 row to “${dbname}”.`).first()).toBeVisible()

  // Only the structure: whoever replaces a database with it loses all rows.
  const started = await fresh.api('POST', `/databases/${id}/backup`, {
    options: { ...DEFAULT_DUMP_OPTIONS, contents: 'schema' },
    testRestore: false,
    offsite: false,
  })
  await page.goto(`${fresh.url}/activity/${started.id}`)
  await expect(status(page)).toHaveText('Done')
  await page.goto(`${fresh.url}/backups`)
  const newest = page.getByRole('row').nth(1)
  await expect(newest).toContainText('Only the structure, no rows')
  await newest.getByRole('link').first().click()
  await link(page, 'Restore').click()
  await expect(page.getByText('This backup does not have everything')).toBeVisible()
  await expect(page.getByText(/rows that are there now are lost/)).toBeHidden()
  await page.getByText('Replace an existing database').click()
  await expect(page.getByText(/rows that are there now are lost/)).toBeVisible()
  await looksRight(page, 'replacing with a backup without rows')
})

test('two-factor sign-in', async ({ page, fresh }) => {
  await page.goto(`${fresh.url}/settings/account`)
  await button(page, 'Switch on').click()
  const setUp = page.getByRole('dialog', { name: 'Switch on two-factor sign-in' })
  await expect(setUp.getByRole('img', { name: /QR code/ })).toBeVisible()
  await setUp.getByText('Scanning does not work?').click()
  const secret = (await setUp.locator('pre').innerText()).replaceAll(' ', '')
  await looksRight(page, 'QR code')
  await setUp.getByLabel('Code from the app').fill('000000')
  await setUp.getByRole('button', { name: 'Switch on' }).click()
  await expect(setUp.getByLabel('Code from the app')).toHaveAttribute('aria-invalid', 'true')
  await setUp.getByLabel('Code from the app').fill(totpCode(secret, currentStep()))
  await setUp.getByRole('button', { name: 'Switch on' }).click()

  const saved = page.getByRole('dialog', { name: 'Save your recovery codes' })
  await expect(saved.getByRole('listitem')).toHaveCount(10)
  await looksRight(page, 'recovery codes')
  const codes = await saved.getByRole('listitem').allInnerTexts()
  await saved.getByRole('button', { name: 'I have saved them' }).click()
  await expect(page.getByText('Two-factor sign-in is on')).toBeVisible()

  const signIn = async () => {
    await button(page, 'Sign out').click()
    await page.getByLabel('Username').fill(USER.username)
    await page.getByLabel('Password', { exact: true }).fill(USER.password)
    await button(page, 'Sign in').click()
    await expect(heading(page)).toHaveText('Enter your code')
  }
  await signIn()
  await page.getByLabel('Code').fill(totpCode(secret, currentStep() + 1))
  await button(page, 'Sign in').click()
  // The address stayed the same, so everybody is back where they were.
  await expect(heading(page)).toHaveText('Account and sign-in')

  await signIn()
  await button(page, 'Use a recovery code').click()
  await page.getByLabel('Recovery code').fill(codes[0]!)
  await button(page, 'Sign in').click()
  await expect(page.getByText('9 of 10 recovery codes are left.')).toBeVisible()
})

test('encrypted backups can be downloaded and read', async ({ page, fresh }) => {
  const { id } = await addDatabase(fresh)
  await page.goto(`${fresh.url}/settings/encryption`)
  await button(page, 'Switch on').click()
  const dialog = page.getByRole('dialog', { name: 'Your recovery key' })
  await expect(dialog.locator('pre')).toHaveText(/^AGE-SECRET-KEY-/)
  await looksRight(page, 'recovery key')
  const key = await download(page, () => dialog.getByRole('button', { name: 'Download as a file' }).click())
  expect(key.bytes.toString()).toContain('AGE-SECRET-KEY-')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByText('Save the recovery key now')).toBeVisible()
  await button(page, 'Show the recovery key').click()
  await dialog.getByRole('button', { name: 'I have saved it' }).click()
  await expect(page.getByText('New backups are encrypted')).toBeVisible()

  await page.goto(`${fresh.url}/databases/${id}`)
  await button(page, 'Back up now').click()
  await page.getByRole('dialog').getByLabel('Note').fill('Before the move')
  await page.getByRole('dialog').getByText('What is in the backup').click()
  await looksRight(page, 'all choices of a backup')
  await page.getByRole('dialog').getByRole('button', { name: 'Start backup' }).click()
  await expect(status(page)).toHaveText('Done')
  await link(page, 'Show the backup').click()
  await expect(page.getByText('PostgreSQL archive, compressed with gzip, encrypted')).toBeVisible()
  await expect(page.getByText('Before the move')).toBeVisible()
  const file = await download(page, () => link(page, 'Download').click())
  expect(file.bytes.subarray(0, 5).toString()).toBe('PGDMP')
})

test('something sensitive asks for the password again', async ({ page, fresh }) => {
  await page.goto(`${fresh.url}/settings/encryption`)
  await button(page, 'Switch on').click()
  const key = page.getByRole('dialog', { name: 'Your recovery key' })
  const file = await download(page, () => key.getByRole('button', { name: 'Download as a file' }).click())
  await key.getByRole('button', { name: 'I have saved it' }).click()
  await fetch('http://127.0.0.1:4179/later', { method: 'POST', body: fresh.url })

  const ask = page.getByRole('dialog', { name: 'Enter your password' })
  const password = ask.getByLabel('Password', { exact: true })
  await button(page, 'Show the recovery key').click()
  await expect(password).toBeFocused()
  await looksRight(page, 'the question for the password')
  await ask.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('alert')).toHaveCount(0)

  // The file as it was saved, with its explanation. After the password, the request goes on by itself.
  await page.getByText('Use a recovery key from another server').click()
  await page.getByLabel('Recovery key', { exact: true }).fill(file.bytes.toString())
  await button(page, 'Add key').click()
  await password.fill('not my password')
  await ask.getByRole('button', { name: 'Continue' }).click()
  await expect(password).toHaveAttribute('aria-invalid', 'true')
  await looksRight(page, 'a wrong password')
  await password.fill(USER.password)
  await ask.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByText('The key was added.')).toBeVisible()
  await expect(page.getByLabel('Recovery key', { exact: true })).toHaveValue('')
})

test('a message reaches a webhook, and the address stays secret', async ({ page, fresh }) => {
  const receiver = await startWebReceiver()
  await page.goto(`${fresh.url}/settings/notifications`)
  await page.getByLabel('By Slack, Discord or a webhook').check()
  await page.getByLabel('Service').selectOption('json')
  await button(page, 'Save').click()
  await expect(page.getByLabel('Webhook address', { exact: true })).toHaveAttribute('aria-invalid', 'true')
  await page.getByLabel('Webhook address', { exact: true }).fill(`${receiver.url}/secret-path`)
  await button(page, 'Send a test message').click()
  await expect(page.getByText('The test message was sent')).toBeVisible()
  expect(receiver.calls).toHaveLength(1)
  // On a slow connection, the form must not come back with the settings from before.
  await page.route('**/api/settings', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 800))
    await route.continue()
  })
  await button(page, 'Save').click()
  await expect(page.getByText('The notifications were saved.')).toBeVisible()
  await link(page, /^Notifications/).click()
  await ready(page)
  await expect(page.getByLabel('Webhook address', { exact: true })).toHaveAttribute(
    'placeholder',
    /^Saved \(127\.0\.0\.1\)/,
  )
  expect(await page.content()).not.toContain('secret-path')
  receiver.stop()
})

test('a second window follows along', async ({ page, context, fresh }) => {
  const { id } = await addDatabase(fresh)
  await page.goto(fresh.url)
  await expect(heading(page)).toHaveText('Things is not backed up')
  const other = await context.newPage()
  await other.goto(`${fresh.url}/databases/${id}`)
  await button(other, 'Back up now').click()
  await other.getByRole('dialog').getByRole('button', { name: 'Start backup' }).click()
  await expect(status(other)).toHaveText('Done')
  // This page was not touched.
  await expect(page.getByText('Backup of Things is done.')).toBeVisible()
  await expect(page.getByText(/Last backup just now/)).toBeVisible()
})

test('a backup that is going on can be followed and stopped', async ({ page, fresh }) => {
  const { id } = await addDatabase(fresh)
  // pg_dump waits for this lock, so there is time to look.
  const release = await fetch('http://127.0.0.1:4179/lock', {
    method: 'POST',
    body: fresh.target.dbname,
  }).then((answer) => answer.text())
  await page.goto(`${fresh.url}/databases/${id}`)
  await button(page, 'Back up now').click()
  await page.getByRole('dialog').getByRole('button', { name: 'Start backup' }).click()
  await expect(status(page)).toHaveText('Running')
  await expect(page.getByText('Write the backup: Running')).toBeVisible()
  await expect(page.getByText(/running for 2 s/)).toBeVisible()
  await looksRight(page, 'a backup that is going on')
  await link(page, 'Overview').click()
  await expect(page.getByRole('progressbar')).toBeVisible()
  await looksRight(page, 'overview while a backup is going on')
  await page.getByRole('link', { name: 'Backup of Things' }).first().click()
  await button(page, 'Stop').click()
  await page.getByRole('dialog').getByRole('button', { name: 'Stop it' }).click()
  await expect(status(page)).toHaveText('Stopped')
  await expect(page.getByText('Stopped by mo.').first()).toBeVisible()
  await fetch('http://127.0.0.1:4179/unlock', { method: 'POST', body: release })
})

test('deleting asks first, and works with the keyboard alone', async ({ page, fresh }) => {
  const { id } = await addDatabase(fresh)
  await fresh.api('POST', `/databases/${id}/backup`, {
    options: DEFAULT_DUMP_OPTIONS,
    testRestore: false,
    offsite: false,
  })
  await page.goto(`${fresh.url}/backups`)
  await page.getByRole('table').getByRole('link').first().click()
  await expect(heading(page)).toHaveText('Backup of Things')
  await button(page, 'Delete').focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Delete this backup?' })
  await expect(dialog).toBeVisible()
  await looksRight(page, 'question before deleting')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(button(page, 'Delete')).toBeFocused()
  await page.keyboard.press('Enter')
  await dialog.getByRole('button', { name: 'Delete backup' }).focus()
  await page.keyboard.press('Enter')
  await expect(heading(page)).toHaveText('Backups')
  await expect(page.getByText('The backup was deleted.')).toBeVisible()
  await expect(page.getByText('No backups yet')).toBeVisible()
})

test('saving goes wrong in plain sight, and never twice', async ({ page, fresh, complaints }) => {
  const { id } = await addDatabase(fresh, 'Things')
  await page.goto(`${fresh.url}/databases/new`)
  await page.getByLabel('Connection string').fill('postgres://me:secret@127.0.0.1:1/shop')
  await page.getByLabel('Name').fill('Things')
  await button(page, 'Connect and save').click()
  await expect(page.getByText('Nothing accepts connections at 127.0.0.1:1.')).toBeVisible()
  await button(page, 'Save without a connection').click()
  await expect(page.getByLabel('Name')).toHaveAccessibleDescription(/already has this name/)
  await expect(page.getByLabel('Name')).toBeFocused()
  // An empty field is named, also after a connection that failed.
  await button(page, 'Connect and save').click()
  await expect(page.getByText('Nothing accepts connections at 127.0.0.1:1.')).toBeVisible()
  await page.getByLabel('Host').fill('')
  await button(page, 'Connect and save').click()
  await expect(page.getByLabel('Host')).toHaveAccessibleDescription(/is required/)
  await page.getByLabel('Host').fill('127.0.0.1')
  await page.getByLabel('Name').fill('Things that sleep')
  await button(page, 'Connect and save').click()
  await button(page, 'Save without a connection').click()
  await expect(heading(page)).toHaveText('When should it be backed up?')

  // The schedule is saved, and only then the connection drops.
  await page.goto(`${fresh.url}/databases/${id}/schedules/new`)
  await page.route(/\/api\/schedules\/[^/]+\/run$/, (route) => route.fulfill({ status: 502, body: '' }))
  await button(page, 'Switch on').click()
  await expect(heading(page)).toHaveText('Things')
  await expect(page.getByText(/The schedule is on\. The first backup could not be started/)).toBeVisible()
  expect(await fresh.api('GET', `/schedules?database=${id}`)).toHaveLength(1)
  expect(complaints.splice(0).every((text) => text.includes('status of 502'))).toBe(true)
})

test('on a new server, the backups in the storage are found again', async ({ page, fresh }) => {
  const storage = await startStorage()
  try {
    // What another server left there: two backups, one of them in the archive of the storage.
    for (const [day, name] of ['01', '02'].entries()) {
      const about = {
        id: `bak_lost0000000${name}0`,
        createdAt: `2026-12-${name}T03:00:00.000Z`,
        database: { name: 'Lost shop', host: 'db', port: 5432, dbname: 'shop' },
        ...{ schedule: 'Every night', compression: 'gzip', sizeBytes: 4 + day, sha256: null },
        ...{ serverVersion: null, toolVersion: null, encoding: null, contents: null },
      }
      const key = `/box/postgres/lost-shop/lost-shop_202612${name}-030000Z.dump`
      storage.files.set(key, Buffer.from('PGDMP'))
      storage.files.set(`${key}.json`, Buffer.from(JSON.stringify(about)))
      if (name === '01') storage.archived.add(`${key}.json`)
    }

    await page.goto(`${fresh.url}/settings/offsite`)
    await page.getByRole('checkbox', { name: 'Keep copies off-site' }).check()
    await page.getByLabel('Service').selectOption({ label: 'Another service' })
    await page.getByLabel('Address (endpoint)').fill(storage.url)
    await page.getByLabel('Bucket', { exact: true }).fill('box')
    await page.getByLabel('Folder in the bucket').fill('postgres')
    await page.getByLabel('Access key').fill('key')
    await page.getByLabel('Secret key', { exact: true }).fill('secret')
    await looksRight(page, 'off-site storage filled in')
    await button(page, 'Test and save').click()
    await expect(heading(page)).toHaveText('Settings')

    await page.goto(`${fresh.url}/settings/offsite`)
    await button(page, 'Look for backups').click()
    const result = page.getByRole('status').filter({ hasText: 'found' })
    await expect(result).toContainText('1 backup found. It is in the list now')
    await expect(result).toContainText('1 backup could not be added')
    await expect(result).toContainText('moved this file to its archive')
    await looksRight(page, 'found one backup and skipped another')
    await result.getByRole('link', { name: 'Backups' }).click()
    await expect(heading(page)).toHaveText('Backups')
    await expect(page.getByRole('main')).toContainText('Lost shop')
  } finally {
    storage.stop()
  }
})

test('unsaved changes are not lost by accident', async ({ page, fresh }) => {
  const { id } = await addDatabase(fresh)
  await page.goto(`${fresh.url}/databases/${id}/edit`)
  await expect(page.getByRole('navigation').getByRole('link', { name: 'Overview' })).toHaveAttribute(
    'aria-current',
    'page',
  )
  await page.getByLabel('Name').fill('Other things')
  await link(page, 'Backups').click()
  const dialog = page.getByRole('dialog', { name: 'Leave without saving?' })
  await dialog.getByRole('button', { name: 'Stay here' }).click()
  await expect(page.getByLabel('Name')).toHaveValue('Other things')
  await button(page, 'Save').click()
  await expect(heading(page)).toHaveText('Other things')
  await link(page, 'Change').click()
  await page.getByLabel('Name').fill('Nothing')
  await link(page, 'Backups').click()
  await dialog.getByRole('button', { name: 'Leave' }).click()
  await expect(heading(page)).toHaveText('Backups')
})

test('a session that ended leads to the sign-in and back', async ({ page, fresh }) => {
  await page.goto(`${fresh.url}/settings`)
  await expect(page.getByText('Off. Nobody hears it when a backup fails.')).toBeVisible()
  await page.context().clearCookies()
  await link(page, /^About/).click()
  await expect(heading(page)).toHaveText('Sign in')
  await page.getByLabel('Username').fill(USER.username)
  await page.getByLabel('Password', { exact: true }).fill(USER.password)
  await button(page, 'Sign in').click()
  await expect(heading(page)).toHaveText('About this installation')
})

test('a server that is gone is said in plain words', async ({ page, fresh, complaints }) => {
  await page.goto(fresh.url)
  await ready(page)
  const lists = /\/api\/backups(\?|$)/
  await page.route(lists, (route) => route.abort())
  await link(page, 'Backups').click()
  await expect(page.getByRole('alert')).toContainText('The app does not answer.')
  await page.unroute(lists)
  await button(page, 'Try again').click()
  await expect(page.getByText('No backups yet')).toBeVisible()
  expect(complaints.splice(0).every((text) => text.includes('net::ERR_FAILED'))).toBe(true)
})

test('the strip of 30 days can be read with the arrow keys', async ({ page, fresh }) => {
  const { id } = await addDatabase(fresh)
  await page.goto(`${fresh.url}/databases/${id}`)
  const strip = page.getByRole('slider')
  await expect(strip).toHaveAccessibleName(/^Last 30 days: a good backup on 0 days/)
  await strip.focus()
  await page.keyboard.press('Home')
  await expect(strip).toHaveAttribute('aria-valuenow', '1')
  await page.keyboard.press('ArrowRight')
  await expect(strip).toHaveAttribute('aria-valuetext', /No backup$/)
})
