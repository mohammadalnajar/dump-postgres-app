import { expect, SESSION, test, USER } from './fixtures.ts'

test('sign in', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Username').fill(USER.username)
  await page.getByLabel('Password', { exact: true }).fill('not my password')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('alert')).toContainText('The username or password is not correct.')
  await page.getByLabel('Password', { exact: true }).fill(USER.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('2 of 4 databases are not safe')
  await page.context().storageState({ path: SESSION })
})
