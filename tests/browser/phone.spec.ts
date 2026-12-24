import type { Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { expect, file, goTo, test } from './fixtures'

/** Moves a finger over the open item. */
const swipe = (page: Page, dx: number, dy = 0) =>
  page.locator('.lightbox figure img').evaluate(
    (element, [dx, dy]) => {
      const send = (type: string, clientX: number, clientY: number) => {
        const event = new Event(type, { bubbles: true, cancelable: true })
        const touch = { identifier: 1, clientX, clientY, target: element }
        element.dispatchEvent(Object.assign(event, { changedTouches: [touch], touches: [touch], targetTouches: [touch] }))
      }
      send('touchstart', 200, 300)
      send('touchend', 200 + dx, 300 + dy)
    },
    [dx, dy],
  )

test('a swipe flips, and scrolling does not', async ({ open, site }) => {
  const bytes = Uint8Array.from(await readFile(file('photo.jpg')))
  for (const name of ['one.jpg', 'two.jpg', 'three.jpg']) await site.upload(site.alice, { name, bytes })
  const page = await open(site.alice)
  const box = page.getByRole('dialog')
  await page.getByTitle('two.jpg').tap()
  await swipe(page, -100)
  await expect(box).toHaveAccessibleName('one.jpg')
  await swipe(page, 100)
  await expect(box).toHaveAccessibleName('two.jpg')
  await swipe(page, 30)
  await swipe(page, 60, 200)
  await expect(box).toHaveAccessibleName('two.jpg')
})

test('no page is wider than the screen', async ({ open, site }) => {
  // An admin has the most tabs, and the longest name a label can have is wider than a phone.
  const { id } = await site.upload(site.admin, { name: `${'long-'.repeat(30)}.jpg` })
  const label = await site.createLabel(site.admin, 'x'.repeat(100), [id])
  await site.publish(site.admin, label.id, 'album', { access: 'token' })
  const page = await open(site.admin)
  const fits = async () => {
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)
    const button = (await page.getByRole('button', { name: 'Sign out' }).boundingBox())!
    expect(button.x + button.width).toBeLessThanOrEqual(page.viewportSize()!.width)
  }
  const shown = { 'My media': page.getByLabel('Filter by label'), Labels: page.getByLabel('Link'), WhatsApp: page.getByRole('button', { name: 'Show QR code' }), 'All media': page.getByLabel('Filter by uploader') }
  for (const [tab, element] of Object.entries(shown)) {
    await goTo(page, tab)
    await expect(element).toBeVisible()
    await fits()
  }
  await goTo(page, 'My media')
  await page.getByRole('button', { name: 'Select' }).tap()
  await fits()
  await goTo(page, 'All labels')
  await expect(page.locator('.admin-labels')).toBeVisible()
  await fits()
})

test('a picker does not open the keyboard by itself', async ({ open, site }) => {
  await site.upload(site.alice, { name: 'one.jpg' })
  const page = await open(site.alice)
  await page.getByTitle('one.jpg').tap()
  await page.getByRole('button', { name: 'Add label' }).tap()
  await expect(page.getByRole('searchbox')).toBeVisible()
  await expect(page.getByRole('searchbox')).not.toBeFocused()
})
