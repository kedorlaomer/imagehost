import { choose, expect, file, isDrawn, test } from './fixtures'

const email = 'alice@example.com'

test.describe('signing in', () => {
  test('with a password lasts until signing out', async ({ page, site: _ }) => {
    await page.goto('/')
    await page.getByLabel('Email').fill(email)
    await page.getByLabel('Password').fill('correct horse')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.getByText('Nothing here yet.')).toBeVisible()
    await expect(page.locator('.user')).toHaveText('alice')
    await page.reload()
    await expect(page.getByText('Nothing here yet.')).toBeVisible()
    await page.getByRole('button', { name: 'Sign out' }).click()
    await expect(page.getByLabel('Password')).toBeVisible()
    await page.reload()
    await expect(page.getByLabel('Password')).toBeVisible()
  })

  test('says why it failed', async ({ page, site: _ }) => {
    await page.goto('/')
    await page.getByLabel('Email').fill(email)
    await page.getByLabel('Password').fill('wrong')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.locator('.error')).toContainText('password invalid')
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  })

  test('works with Google', async ({ page, site: _ }) => {
    await page.goto('/')
    await page.getByRole('button', { name: 'Continue with Google' }).click()
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
    expect(page.url()).not.toContain('access_token')
  })
})

test('signing up needs the link from the mail', async ({ page, site }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Sign up' }).click()
  await page.getByLabel('Email').fill('new@example.com')
  await page.getByLabel('Password').fill('long enough')
  await page.getByRole('button', { name: 'Create account' }).click()
  await expect(page.locator('.notice')).toContainText('confirmation link to new@example.com')
  await page.goto('about:blank')
  await page.goto(`/${site.identity.linkFor('new@example.com')}`)
  await expect(page.locator('.user')).toHaveText('new')
})

test('a forgotten password can be replaced', async ({ page, site }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Forgot password?' }).click()
  await page.getByLabel('Email').fill(email)
  await page.getByRole('button', { name: 'Send reset link' }).click()
  await expect(page.locator('.notice')).toContainText('reset link')
  await page.goto('about:blank')
  await page.goto(`/${site.identity.linkFor(email)}`)
  await page.getByLabel('New password').fill('brand new one')
  await page.getByRole('button', { name: 'Save password' }).click()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill('brand new one')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.user')).toHaveText('alice')
})

test('a link that was already used says so', async ({ page, site: _ }) => {
  await page.goto('/#recovery_token=used')
  await expect(page.locator('.error')).toBeVisible()
  await expect(page.getByLabel('Password')).toBeVisible()
})

test.describe('without an account', () => {
  test('images can be sent in, and nothing else', async ({ page, site }) => {
    await page.goto('/')
    await choose(page, 'photo.jpg', 'film.webm', 'huge.png')
    await expect(page.getByText('1 image uploaded.')).toBeVisible()
    await expect(page.getByText('film.webm: unsupported type')).toBeVisible()
    await expect(page.getByText('huge.png: larger than 16 MB')).toBeVisible()
    await isDrawn(page, '.anonymous-list .done img')
    const [{ ownerId, record }] = await site.storage.listReadyRecords()
    expect([ownerId, record.name, record.width, record.height, record.hasThumbnail]).toEqual(['anonymous', 'photo.jpg', 640, 360, true])
  })

  test('an upload that keeps failing says so', async ({ page, site }) => {
    site.trouble.on = ({ path }) => (path.endsWith('/complete') ? 409 : undefined)
    await page.goto('/')
    await page.locator('input[type=file]').setInputFiles(file('photo.jpg'))
    await expect(page.locator('.anonymous-list .failed')).toContainText('Trouble (409)')
  })
})
