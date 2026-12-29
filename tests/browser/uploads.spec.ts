import type { Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { choose, expect, file, goTo, isDrawn, MB, onConfirm, test, tiles, type Site } from './fixtures'

const CHUNKS = 10
const uploads = (page: Page) => page.locator('ul.uploads li')
const sentChunks = (site: Site) => site.requests.filter((r) => r.method === 'PUT' && r.path.includes('/chunks/'))
const remembered = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('upload:')).length)

/** Lets chunks through until `count` have been, then holds the rest until released. */
function holdAfter(site: Site, count: number) {
  let passed = 0
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  site.trouble.on = async ({ path }) => {
    if (path.includes('/chunks/') && ++passed > count) await released
  }
  return { release }
}

/** Starts the large upload and waits until some of it has arrived. */
async function startLarge(page: Page, site: Site, count = 4) {
  const hold = holdAfter(site, count)
  await choose(page, 'large.webm')
  await expect.poll(async () => (await page.locator('ul.uploads progress').getAttribute('value')) ?? '0').toBe(String(count / CHUNKS))
  return hold
}

/** The one file in the gallery is the large one, and complete. */
async function expectLarge(page: Page, site: Site) {
  await expect(tiles(page)).toHaveCount(1, { timeout: 20_000 })
  await expect(uploads(page)).toHaveCount(0)
  const [{ ownerId, record }] = await site.storage.listReadyRecords()
  expect([ownerId, record.name, record.size]).toEqual([site.alice.id, 'large.webm', 38 * MB])
  expect(await remembered(page)).toBe(0)
}

test('photos and videos show up with thumbnail, size and length', async ({ open, site }) => {
  const page = await open(site.alice)
  await choose(page, 'photo.jpg', 'film.webm')
  await expect(tiles(page)).toHaveCount(2)
  await expect(uploads(page)).toHaveCount(0)
  for (const name of ['photo.jpg', 'film.webm']) await isDrawn(page, `.tile[title="${name}"] img`)
  await expect(page.getByTitle('film.webm').locator('.badge')).toHaveText('▶ 0:04')
  const records = (await site.storage.listReadyRecords()).map(({ record }) => record)
  expect(records.find((r) => r.name === 'photo.jpg')).toMatchObject({ type: 'image/jpeg', width: 640, height: 360 })
  expect(records.find((r) => r.name === 'film.webm')).toMatchObject({ type: 'video/webm', width: 320, height: 240 })
  await page.reload()
  await expect(tiles(page)).toHaveCount(2)
})

test('a video the browser never loads is uploaded without a thumbnail', async ({ open, page, site }) => {
  // Neither loaded nor refused, which is all the page gets to see of a decoder that is stuck.
  await page.addInitScript(() => Object.defineProperty(HTMLMediaElement.prototype, 'src', { set() {} }))
  await page.clock.install()
  await open(site.alice)
  await choose(page, 'film.webm')
  await expect(uploads(page)).toHaveCount(1)
  await page.clock.runFor(21_000)
  await expect(tiles(page)).toHaveCount(1)
  await expect(uploads(page)).toHaveCount(0)
  const [{ record }] = await site.storage.listReadyRecords()
  expect(record).toMatchObject({ name: 'film.webm', status: 'ready', hasThumbnail: false })
})

test('files can be dropped onto the gallery', async ({ open, site }) => {
  const page = await open(site.alice)
  const bytes = (await readFile(file('portrait.png'))).toString('base64')
  const dataTransfer = await page.evaluateHandle((data) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], 'dropped.png', { type: 'image/png' }))
    return transfer
  }, bytes)
  await page.locator('.gallery').dispatchEvent('drop', { dataTransfer })
  await expect(page.getByTitle('dropped.png')).toBeVisible()
})

test('what cannot be uploaded is refused at once, and can be dismissed', async ({ open, site }) => {
  const page = await open(site.alice)
  await choose(page, 'huge.webm', 'huge.png', 'empty.png', 'key.pem')
  await expect(uploads(page)).toHaveCount(4)
  for (const reason of ['huge.webm: larger than 1 GB', 'huge.png: larger than 16 MB', 'empty.png: file is empty', 'key.pem: unsupported type']) {
    await expect(page.getByText(reason)).toBeVisible()
  }
  expect(site.requests.filter((r) => r.path.startsWith('/api/uploads'))).toEqual([])
  for (let left = 4; left > 0; left--) await page.getByRole('button', { name: 'Dismiss' }).first().click()
  await expect(uploads(page)).toHaveCount(0)
})

test('after a reload, choosing the file again sends only the rest', async ({ open, site }) => {
  const page = await open(site.alice)
  const hold = await startLarge(page, site)
  await page.reload()
  hold.release()
  site.trouble.on = null
  await expect(page.getByText('Nothing here yet.')).toBeVisible()
  expect(await remembered(page)).toBe(1)
  await expect.poll(async () => (await site.storage.dataStore().list()).blobs.length).toBeGreaterThanOrEqual(5)
  const id = sentChunks(site)[0].path.split('/')[3]
  site.requests.length = 0
  await choose(page, 'large.webm')
  await expectLarge(page, site)
  expect(sentChunks(site).length).toBeLessThanOrEqual(CHUNKS - 4)
  expect(sentChunks(site).every((r) => r.path.includes(id))).toBe(true)
})

test('waits out a dropped connection', async ({ open, site, context }) => {
  const page = await open(site.alice)
  const hold = await startLarge(page, site)
  await context.setOffline(true)
  hold.release()
  await expect(page.getByText('Interrupted, retrying…')).toBeVisible({ timeout: 15_000 })
  await context.setOffline(false)
  await expectLarge(page, site)
})

test('tries again when the server has trouble', async ({ open, site }) => {
  const page = await open(site.alice)
  const failed = new Set<string>()
  site.trouble.on = ({ method, path }) => {
    if (method === 'GET' || !path.startsWith('/api/uploads') || failed.has(path)) return
    failed.add(path)
    return 503
  }
  await choose(page, 'photo.jpg')
  await expect(tiles(page)).toHaveCount(1, { timeout: 20_000 })
  expect(failed.size).toBe(4)
})

test('renews a login that expires meanwhile, once', async ({ open, site }) => {
  const page = await open(site.alice)
  const hold = await startLarge(page, site)
  site.identity.expireLogins()
  hold.release()
  await expectLarge(page, site)
  expect(site.identity.renewals).toBe(1)
})

test('does not renew the login again for a request that was sent before', async ({ open, site }) => {
  const page = await open(site.alice)
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  let passed = 0
  site.trouble.on = async ({ path }) => {
    if (!path.includes('/chunks/') || ++passed <= 4) return
    // Three are on their way with the old login. One of them is refused only after the
    // others have had it renewed.
    const last = passed === 7
    await released
    if (last) await expect.poll(() => site.identity.renewals).toBe(1)
    if (last) await new Promise((resolve) => setTimeout(resolve, 300))
  }
  await choose(page, 'large.webm')
  await expect.poll(() => passed).toBe(7)
  site.identity.expireLogins()
  release()
  await expectLarge(page, site)
  expect(site.identity.renewals).toBe(1)
})

test('renews the login even if Identity could not be reached at first', async ({ open, site }) => {
  const page = await open(site.alice)
  const hold = await startLarge(page, site)
  site.identity.expireLogins()
  site.identity.down = true
  hold.release()
  await expect(page.getByText('Interrupted, retrying…')).toBeVisible({ timeout: 15_000 })
  site.identity.down = false
  await expectLarge(page, site)
  await page.reload()
  await expect(tiles(page)).toHaveCount(1)
})

test('asks to sign in again when the login cannot be renewed, and then goes on', async ({ open, site }) => {
  const page = await open(site.alice)
  const hold = await startLarge(page, site)
  site.identity.endSessions()
  hold.release()
  await expect(page.getByLabel('Email')).toBeVisible()
  await expect(page.locator('.error')).toContainText('Your login has expired')
  expect(await remembered(page)).toBe(1)
  await page.getByLabel('Email').fill('alice@example.com')
  await page.getByLabel('Password').fill('correct horse')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
  site.requests.length = 0
  await choose(page, 'large.webm')
  await expectLarge(page, site)
  expect(sentChunks(site).length).toBeLessThanOrEqual(CHUNKS - 4)
})

test('cancelling deletes what has arrived', async ({ open, site }) => {
  const page = await open(site.alice)
  const hold = await startLarge(page, site)
  await choose(page, 'large.webm')
  await expect(page.getByText('large.webm: already being uploaded')).toBeVisible()
  await page.getByRole('button', { name: 'Dismiss' }).click()
  await page.getByRole('button', { name: 'Cancel' }).click()
  hold.release()
  await expect(uploads(page)).toHaveCount(0)
  expect(await remembered(page)).toBe(0)
  await expect.poll(async () => (await site.storage.recordStore().list()).blobs.length).toBe(0)
})

test('goes on while another tab of the app is open', async ({ open, site }) => {
  const page = await open(site.alice)
  const hold = await startLarge(page, site)
  await goTo(page, 'Labels')
  await expect(page.getByText('No labels yet.')).toBeVisible()
  await goTo(page, 'My media')
  await expect(uploads(page)).toHaveCount(1)
  await goTo(page, 'Labels')
  hold.release()
  await expect.poll(async () => (await site.storage.listReadyRecords()).length, { timeout: 20_000 }).toBe(1)
  await goTo(page, 'My media')
  await expectLarge(page, site)
})

test('stops when signing out, and never lands in the next account', async ({ open, site }) => {
  const page = await open(site.alice)
  const hold = holdAfter(site, 0)
  // Two are sent at a time, so the photo is still waiting for its turn.
  await choose(page, 'large.webm', 'film.webm', 'photo.jpg')
  await expect.poll(() => new Set(sentChunks(site).map((r) => r.path.split('/')[3])).size).toBe(2)
  await page.getByRole('button', { name: 'Sign out' }).click()
  // Without a reload, which would stop them anyway.
  await page.getByLabel('Email').fill(site.bob.email)
  await page.getByLabel('Password').fill('correct horse')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.user')).toHaveText('bob')
  await expect(page.getByText('Nothing here yet.')).toBeVisible()
  await expect(uploads(page)).toHaveCount(0)
  site.requests.length = 0
  hold.release()
  await choose(page, 'portrait.png')
  await expect(page.getByTitle('portrait.png')).toBeVisible()
  // Long enough for a retry of what was stopped.
  await page.waitForTimeout(2500)
  expect((await site.storage.listReadyRecords()).map((r) => [r.ownerId, r.record.name])).toEqual([[site.bob.id, 'portrait.png']])
  expect(site.requests.filter((r) => r.method === 'POST' && r.path === '/api/uploads')).toHaveLength(1)
})

test('starts over when the upload was deleted meanwhile', async ({ open, site }) => {
  const page = await open(site.alice)
  const hold = await startLarge(page, site)
  const [{ key }] = (await site.storage.recordStore().list()).blobs
  await site.storage.deleteMedia(site.alice.id, key.split('/')[1])
  hold.release()
  await expect(page.getByText('large.webm: Not found')).toBeVisible()
  expect(await remembered(page)).toBe(0)
  await page.getByRole('button', { name: 'Dismiss' }).click()
  await choose(page, 'large.webm')
  await expectLarge(page, site)
})

test('a file deleted right after it was uploaded stays deleted', async ({ open, site }) => {
  const page = await open(site.alice)
  await choose(page, 'photo.jpg')
  await page.getByTitle('photo.jpg').click()
  const asked = onConfirm(page)
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
  expect(await asked).toContain('Delete “photo.jpg” for good?')
  await expect(page.getByText('Nothing here yet.')).toBeVisible()
  await expect.poll(async () => (await site.storage.dataStore().list()).blobs.length).toBe(0)
})
