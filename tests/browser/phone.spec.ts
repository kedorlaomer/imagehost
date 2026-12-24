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

// Known bug: the header doesn't wrap, so “Sign out” sticks out and every page scrolls sideways.
test.fail('no page is wider than the screen', async ({ open, site }) => {
  const page = await open(site.alice)
  const fits = () => expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)
  await fits()
  await goTo(page, 'Labels')
  await expect(page.getByText('No labels yet.')).toBeVisible()
  await fits()
  await goTo(page, 'WhatsApp')
  await expect(page.getByRole('button', { name: 'Show QR code' })).toBeVisible()
  await fits()
})

// Known bug: the list of labels is as wide as the longest name in it.
test.fail('a long label name does not widen the page', async ({ open, site }) => {
  const { id } = await site.upload(site.alice)
  await site.createLabel(site.alice, 'x'.repeat(100), [id])
  const page = await open(site.alice)
  const { x, width } = (await page.getByLabel('Filter by label').boundingBox())!
  expect(x + width).toBeLessThanOrEqual(page.viewportSize()!.width)
})

test('a picker does not open the keyboard by itself', async ({ open, site }) => {
  await site.upload(site.alice, { name: 'one.jpg' })
  const page = await open(site.alice)
  await page.getByTitle('one.jpg').tap()
  await page.getByRole('button', { name: 'Add label' }).tap()
  await expect(page.getByRole('searchbox')).toBeVisible()
  await expect(page.getByRole('searchbox')).not.toBeFocused()
})
