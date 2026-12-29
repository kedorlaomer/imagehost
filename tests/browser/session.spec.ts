import { expect, goTo, test } from './fixtures'

// A login expires while the page is open, as it does after the laptop slept overnight. The
// cookies still look signed in; every request the app makes is refused until the login is
// renewed, or until signing in again is the only way on.
test.describe('a login that expires meanwhile', () => {
  test('renews it, and goes on without a word', async ({ open, site }) => {
    const page = await open(site.alice)
    site.identity.expireLogins()
    await goTo(page, 'Labels')
    await page.getByLabel('New label').fill('holidays')
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(page.getByLabel('Name')).toHaveValue('holidays')
    await expect(page.locator('.error')).toHaveCount(0)
    expect(site.identity.renewals).toBe(1)
  })

  test('asks to sign in again when only signing in again helps', async ({ open, site }) => {
    const page = await open(site.alice)
    site.identity.endSessions()
    await goTo(page, 'Labels')
    await expect(page.getByLabel('Email')).toBeVisible()
    await expect(page.locator('.error')).toContainText('Your login has expired')
  })
})