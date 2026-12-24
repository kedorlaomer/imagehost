import { expect, file, goTo, isDrawn, onConfirm, test, tiles, type Site } from './fixtures'
import { readFile } from 'node:fs/promises'
import type { Person } from '../support/site'

const bytesOf = async (name: string) => Uint8Array.from(await readFile(file(name)))

/** Uploads real files as somebody; the last one is the newest. */
async function fill(site: Site, person: Person, names = ['one.jpg', 'two.jpg', 'three.jpg']) {
  const records = []
  for (const name of names) {
    const film = name.endsWith('.webm')
    const bytes = await bytesOf(film ? 'film.webm' : 'photo.jpg')
    records.push(await site.upload(person, { name, type: film ? 'video/webm' : 'image/jpeg', bytes, thumbnail: !film }))
  }
  return records
}

test.describe('the lightbox', () => {
  test('flips with arrows and keys, up to either end, and closes', async ({ open, site }) => {
    await fill(site, site.alice)
    const page = await open(site.alice)
    const box = page.getByRole('dialog')
    await page.getByTitle('two.jpg').click()
    await expect(box).toHaveAccessibleName('two.jpg')
    await isDrawn(page, '.lightbox figure img')
    await box.getByRole('button', { name: 'Next' }).click()
    await expect(box).toHaveAccessibleName('one.jpg')
    await expect(box.getByRole('button', { name: 'Next' })).toHaveCount(0)
    await page.keyboard.press('ArrowRight')
    await expect(box).toHaveAccessibleName('one.jpg')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ArrowLeft')
    await expect(box).toHaveAccessibleName('three.jpg')
    await expect(box.getByRole('button', { name: 'Previous' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(box).toHaveCount(0)
    await page.getByTitle('two.jpg').click()
    await box.getByRole('button', { name: 'Close' }).click()
    await expect(box).toHaveCount(0)
  })

  test('plays a video, and can jump in it', async ({ open, site }) => {
    await fill(site, site.alice, ['film.webm'])
    const page = await open(site.alice)
    await page.getByTitle('film.webm').click()
    const video = page.locator('.lightbox video')
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 15_000 }).toBeGreaterThan(0.2)
    await video.evaluate((v: HTMLVideoElement) => void (v.currentTime = 3))
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime >= 3 && !v.seeking)).toBe(true)
  })

  test('has the neighbours ready before they are asked for', async ({ open, site }) => {
    const [, , , four] = await fill(site, site.alice, ['1.jpg', '2.jpg', '3.jpg', '4.jpg'])
    const page = await open(site.alice)
    await page.getByTitle('2.jpg').click()
    const loaded = () => new Set(site.requests.filter((r) => r.path.endsWith('/content')).map((r) => r.path)).size
    await expect.poll(loaded).toBe(3)
    expect(site.requests.some((r) => r.path.includes(four.id) && r.path.endsWith('/content'))).toBe(false)
  })
})

test.describe('deleting', () => {
  test('asks first, and deletes what is selected', async ({ open, site }) => {
    await fill(site, site.alice)
    const page = await open(site.alice)
    await page.getByRole('button', { name: 'Select' }).click()
    await expect(page.getByRole('button', { name: 'Delete' })).toBeDisabled()
    await page.getByTitle('one.jpg').click()
    await page.getByTitle('two.jpg').click()
    await expect(page.getByText('2 selected')).toBeVisible()
    const refused = onConfirm(page, false)
    await page.getByRole('button', { name: 'Delete 2' }).click()
    expect(await refused).toContain('Delete 2 items for good?')
    await expect(tiles(page)).toHaveCount(3)
    void onConfirm(page)
    await page.getByRole('button', { name: 'Delete 2' }).click()
    await expect(tiles(page)).toHaveCount(1)
    await expect.poll(async () => (await site.mediaIds(site.alice)).length).toBe(1)
  })

  test('puts back what could not be deleted, and says so', async ({ open, site }) => {
    await fill(site, site.alice)
    const page = await open(site.alice)
    site.trouble.on = ({ method }) => (method === 'DELETE' ? 500 : undefined)
    await page.getByTitle('two.jpg').click()
    void onConfirm(page)
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
    await expect(page.getByText('Could not delete “two.jpg”. Please try again.')).toBeVisible()
    await expect(tiles(page).nth(1)).toHaveAttribute('title', 'two.jpg')
  })
})

test('says when the media cannot be loaded', async ({ open, site }) => {
  site.trouble.on = ({ path }) => (path === '/api/media' ? 500 : undefined)
  const page = await open(site.alice)
  await expect(page.getByText('Could not load your media (500)')).toBeVisible()
})

test.describe('labelling', () => {
  test('creates, sets and takes off labels, for one item and for several', async ({ open, site }) => {
    const [one] = await fill(site, site.alice)
    await site.createLabel(site.alice, 'Beach', [one.id])
    const page = await open(site.alice)
    await page.getByRole('button', { name: 'Select' }).click()
    await page.getByTitle('one.jpg').click()
    await page.getByTitle('two.jpg').click()
    await page.getByRole('button', { name: 'Label…' }).click()
    const picker = page.getByRole('form', { name: 'Labels' })
    const beach = picker.getByRole('checkbox', { name: 'Beach' })
    // Only one of the two has it: neither on nor off, until it is clicked.
    expect(await beach.evaluate((c: HTMLInputElement) => c.indeterminate)).toBe(true)
    await beach.click()
    await picker.getByRole('searchbox').fill('Family')
    await picker.getByRole('button', { name: 'Create “Family”' }).click()
    await picker.getByRole('button', { name: 'Apply' }).click()
    await expect(picker).toHaveCount(0)

    const filter = page.getByLabel('Filter by label')
    await filter.selectOption({ label: 'Family (2)' })
    await expect(tiles(page)).toHaveCount(2)
    await page.getByTitle('one.jpg').click()
    await expect(page.locator('.chip')).toHaveText(['Beach', 'Family'])
    await page.getByRole('button', { name: 'Edit labels' }).click()
    await picker.getByRole('checkbox', { name: 'Family' }).click()
    await picker.getByRole('button', { name: 'Apply' }).click()
    await expect(page.locator('.chip')).toHaveText(['Beach'])
    await page.keyboard.press('Escape')
    await expect(tiles(page)).toHaveCount(1)
    expect((await site.labelsOf(site.alice)).map((l) => [l.name, l.items.length])).toEqual([['Beach', 2], ['Family', 1]])
  })

  test('works with the keyboard alone', async ({ open, site }) => {
    await fill(site, site.alice, ['one.jpg'])
    for (const name of ['Beach', 'Mountains']) await site.createLabel(site.alice, name)
    const page = await open(site.alice)
    await page.getByTitle('one.jpg').click()
    await page.getByRole('button', { name: 'Add label' }).click()
    await expect(page.getByRole('searchbox')).toBeFocused()
    await page.keyboard.type('moun')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('checkbox', { name: 'Mountains' })).toBeChecked()
    await expect(page.getByRole('searchbox')).toHaveValue('')
    await page.getByRole('button', { name: 'Apply' }).click()
    await expect(page.locator('.chip')).toHaveText(['Mountains'])
  })

  test('stays open when it fails, for another try', async ({ open, site }) => {
    await fill(site, site.alice, ['one.jpg'])
    await site.createLabel(site.alice, 'Beach')
    const page = await open(site.alice)
    await page.getByTitle('one.jpg').click()
    await page.getByRole('button', { name: 'Add label' }).click()
    site.trouble.on = ({ path }) => (path.endsWith('/items') ? 500 : undefined)
    await page.getByRole('checkbox', { name: 'Beach' }).click()
    await page.getByRole('button', { name: 'Apply' }).click()
    await expect(page.locator('.dialog .error')).toHaveText('Trouble (500)')
    site.trouble.on = null
    await page.getByRole('button', { name: 'Apply' }).click()
    await expect(page.locator('.chip')).toHaveText(['Beach'])
  })
})

test.describe('an admin', () => {
  test("sees everybody's media, and labels it with anybody's label", async ({ open, site }) => {
    await fill(site, site.alice, ['alices.jpg'])
    await fill(site, site.bob, ['bobs.jpg'])
    await site.uploadAnonymously(await bytesOf('photo.jpg'))
    await site.createLabel(site.alice, 'Party')
    await site.createLabel(site.bob, 'Party')
    const page = await open(site.admin)
    await goTo(page, 'All media')
    await expect(tiles(page)).toHaveCount(3)
    await expect(page.getByRole('button', { name: 'Upload' })).toHaveCount(0)

    await page.getByRole('button', { name: 'Select' }).click()
    await page.getByTitle('anon.jpg').click()
    await expect(page.getByText('anonymous uploads cannot be labelled')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Label…' })).toBeDisabled()
    await page.getByTitle('anon.jpg').click()
    await page.getByTitle('alices.jpg').click()
    await page.getByRole('button', { name: 'Label…' }).click()
    const bobs = page.getByRole('listitem').filter({ hasText: site.bob.email }).getByRole('checkbox')
    await bobs.click()
    await page.getByRole('button', { name: 'Apply' }).click()
    await expect(page.getByRole('form', { name: 'Labels' })).toHaveCount(0)
    expect((await site.labelsOf(site.bob))[0].items).toHaveLength(1)
    expect((await site.labelsOf(site.alice))[0].items).toHaveLength(0)

    await page.getByLabel('Filter by uploader').selectOption(site.bob.id)
    await expect(tiles(page)).toHaveCount(1)
    await page.getByTitle(/^bobs.jpg/).click()
    const asked = onConfirm(page)
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
    expect(await asked).toContain(`uploaded by ${site.bob.email}`)
    await expect.poll(() => site.mediaIds(site.bob)).toEqual([])
  })

  test('can use the list of labels however long their names are', async ({ open, site }) => {
    const label = await site.createLabel(site.alice, 'x'.repeat(100))
    await site.publish(site.alice, label.id, 'album')
    const page = await open(site.admin)
    await goTo(page, 'All labels')
    await expect(page.locator('.admin-labels')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)
  })

  test('is the only one offered the admin tabs', async ({ open, site }) => {
    const page = await open(site.alice)
    await expect(page.getByText('Nothing here yet.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'All media' })).toHaveCount(0)
  })

  test("switches off and deletes others' publications", async ({ open, site }) => {
    const label = await site.createLabel(site.alice, 'Holidays')
    await site.publish(site.alice, label.id, 'feed', { title: 'My feed' })
    const page = await open(site.admin)
    await goTo(page, 'All labels')
    const row = page.getByRole('row').filter({ hasText: 'Holidays' })
    await row.getByRole('button', { name: 'Switch off' }).click()
    await expect(row.locator('.tag')).toHaveText('off')
    expect((await site.labelsOf(site.alice))[0].feed?.enabled).toBe(false)
    void onConfirm(page)
    await row.locator('.admin-publication').getByRole('button', { name: 'Delete' }).click()
    await expect(row.locator('.admin-publication')).toHaveCount(0)
    const asked = onConfirm(page)
    await row.getByRole('button', { name: 'Delete' }).click()
    expect(await asked).toContain('Their media is kept.')
    await expect(page.getByText('Nobody has created a label yet.')).toBeVisible()
  })
})
