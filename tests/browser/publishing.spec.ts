import type { Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { publicationPath, type Publication } from '../../shared/labels'
import { expect, file, goTo, isDrawn, onConfirm, test, type Site } from './fixtures'

const card = (page: Page) => page.locator('.label-card')
const album = (page: Page) => page.locator('.publication').filter({ hasText: 'Photo album' })

/** A published album of two photos and a film. */
async function publishAlbum(site: Site, access: 'public' | 'token' = 'token'): Promise<Publication> {
  const bytes = Uint8Array.from(await readFile(file('photo.jpg')))
  const film = Uint8Array.from(await readFile(file('film.webm')))
  const ids = [
    await site.upload(site.alice, { name: 'film.webm', type: 'video/webm', bytes: film, thumbnail: false }),
    await site.upload(site.alice, { name: 'one.jpg', bytes }),
    await site.upload(site.alice, { name: 'two.jpg', bytes }),
  ].map((r) => r.id)
  const label = await site.createLabel(site.alice, 'Summer', ids)
  return site.publish(site.alice, label.id, 'album', { access, title: 'Summer <3' })
}

test.describe('the Labels tab', () => {
  test('creates, renames, describes and deletes a label', async ({ open, site }) => {
    const page = await open(site.alice)
    await goTo(page, 'Labels')
    await page.getByLabel('New label').fill('Holidays')
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(card(page)).toHaveCount(1)
    await expect(page.getByLabel('New label')).toHaveValue('')
    await card(page).getByLabel('Name').fill('Vacation')
    await card(page).getByPlaceholder(/^Description/).fill('Sun and sea')
    await card(page).getByLabel('Name').focus()
    await expect.poll(() => site.labelsOf(site.alice)).toMatchObject([{ name: 'Vacation', description: 'Sun and sea' }])
    // A label always has a name.
    await card(page).getByLabel('Name').fill('')
    await page.keyboard.press('Enter')
    await expect(card(page).getByLabel('Name')).toHaveValue('Vacation')
    void onConfirm(page)
    await card(page).getByRole('button', { name: 'Delete label' }).click()
    await expect(page.getByText('No labels yet.')).toBeVisible()
    expect(await site.labelsOf(site.alice)).toEqual([])
  })

  test('says when a name is taken', async ({ open, site }) => {
    await site.createLabel(site.alice, 'Holidays')
    const page = await open(site.alice)
    await goTo(page, 'Labels')
    await page.getByLabel('New label').fill('holidays')
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(page.locator('.error')).toHaveText('There is already a label called “holidays”')
    await expect(page.getByLabel('New label')).toHaveValue('holidays')
  })

  test('publishes an album with a link that works, until it is taken back', async ({ open, site, browser }) => {
    await site.createLabel(site.alice, 'Summer', [(await site.upload(site.alice)).id])
    const page = await open(site.alice)
    const context = await browser.newContext({ ignoreHTTPSErrors: true })
    const visitor = await context.newPage()
    const visit = async (url: string) => (await visitor.goto(url))!.status()
    await goTo(page, 'Labels')
    await album(page).getByRole('button', { name: 'Publish with token' }).click()
    const link = album(page).getByLabel('Link')
    const first = await link.inputValue()
    expect(first).toContain('?token=')
    expect(await visit(first)).toBe(200)

    void onConfirm(page)
    await album(page).getByRole('button', { name: 'Rotate token' }).click()
    await expect(link).not.toHaveValue(first)
    const second = await link.inputValue()
    expect([await visit(first), await visit(second)]).toEqual([404, 200])

    await album(page).getByRole('button', { name: 'Switch off' }).click()
    await expect(album(page).getByRole('button', { name: 'Switch on' })).toBeVisible()
    expect(await visit(second)).toBe(404)
    await album(page).getByRole('button', { name: 'Switch on' }).click()
    await expect(album(page).getByRole('link', { name: 'Open album' })).toBeVisible()
    expect(await visit(second)).toBe(200)

    void onConfirm(page)
    await album(page).getByLabel('Access').selectOption('public')
    await expect(link).not.toHaveValue(/token/)
    expect(await visit(await link.inputValue())).toBe(200)
    const asked = onConfirm(page)
    await album(page).getByRole('button', { name: 'Delete' }).click()
    expect(await asked).toContain('Delete the photo album?')
    await expect(album(page).getByText('Not published.')).toBeVisible()
    await context.close()
  })
})

test.describe('an album', () => {
  test('opens for anybody with the link, and flips through its items', async ({ page, site }) => {
    const published = await publishAlbum(site)
    await page.goto(publicationPath('album', published))
    await expect(page).toHaveTitle('Summer <3')
    await expect(page.locator('ul.grid button.tile')).toHaveCount(3)
    await isDrawn(page, 'ul.grid .tile img')
    await page.getByTitle('one.jpg').click()
    await expect(page.getByText('2 / 3')).toBeVisible()
    await isDrawn(page, '.lightbox figure img')
    await page.keyboard.press('ArrowLeft')
    await expect(page.locator('.lightbox video')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    // The page already has the album; the app doesn't ask for it again.
    expect(site.requests.filter((r) => r.path.endsWith('/album'))).toEqual([])
  })

  test('does not look different once the app takes over', async ({ page, browser, site }) => {
    const published = await publishAlbum(site)
    const url = publicationPath('album', published)
    const captions = (p: Page) => p.locator('.album').first().innerText()
    await page.goto(url)
    await expect(page.locator('button.tile')).toHaveCount(3)
    const context = await browser.newContext({ ignoreHTTPSErrors: true, javaScriptEnabled: false })
    const plain = await context.newPage()
    await plain.goto(new URL(url, page.url()).href)
    expect(await captions(plain)).toBe(await captions(page))
    await context.close()
  })

  test('can be read without JavaScript', async ({ browser, site, server }) => {
    const published = await publishAlbum(site)
    const context = await browser.newContext({ ignoreHTTPSErrors: true, javaScriptEnabled: false })
    const page = await context.newPage()
    await page.goto(server.url + publicationPath('album', published))
    await expect(page.getByRole('heading')).toHaveText('Summer <3')
    const href = await page.getByTitle('one.jpg').getAttribute('href')
    const res = await context.request.get(server.url + href)
    expect([res.status(), res.headers()['content-type']]).toEqual([200, 'image/jpeg'])
    await context.close()
  })

  test('that is not there says so', async ({ page, site: _ }) => {
    await page.goto(`/albums/${'0'.repeat(32)}`)
    await expect(page.locator('.error')).toContainText('This album does not exist')
  })
})
