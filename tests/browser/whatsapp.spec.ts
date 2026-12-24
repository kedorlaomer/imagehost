import { readFile } from 'node:fs/promises'
import type { SendRequest, WhatsAppItem } from '../../shared/whatsapp'
import { expect, file, goTo, isDrawn, onConfirm, test, tiles, type Site } from './fixtures'

// The sync run is not part of these: they set down what it would have.
const MUM = '4915112345678@s.whatsapp.net'
const GROUP = '123-456@g.us'
const itemId = (n: number) => n.toString(16).padStart(32, '0')

async function link(site: Site, state: object = {}) {
  const now = new Date().toISOString()
  await site.whatsapp.stateStore().setJSON(site.alice.id, { phase: 'linked', me: { id: '491701:3@s.whatsapp.net', name: 'Alice' }, lastSyncAt: now, triggeredAt: now, ...state })
  await site.whatsapp.indexStore().setJSON(`${site.alice.id}/names`, { [MUM]: 'Mum', [GROUP]: 'Family' })
  await site.whatsapp.indexStore().setJSON(`${site.alice.id}/chats`, [MUM, GROUP].map((jid) => ({ jid, name: '', count: 1, latest: now })))
}

async function store(site: Site, changes: Partial<WhatsAppItem>[]) {
  const photo = Uint8Array.from(await readFile(file('photo.jpg')))
  const items = changes.map((change, n): WhatsAppItem => ({
    id: itemId(n + 1),
    chat: MUM,
    sender: MUM,
    fromMe: false,
    isStatus: false,
    sentAt: `2026-04-${String(20 - n).padStart(2, '0')}T10:00:00.000Z`,
    kind: 'image',
    type: 'image/jpeg',
    size: photo.length,
    state: 'ready',
    hasThumbnail: false,
    ...change,
  }))
  await site.whatsapp.indexStore().setJSON(`${site.alice.id}/items/2026-04`, items)
  for (const item of items) if (item.state === 'ready') await site.whatsapp.waDataStore().set(site.whatsapp.waChunkKey(site.alice.id, item.id, 0), photo.buffer)
  return items
}

test.describe('linking', () => {
  test('shows the QR code as soon as there is one', async ({ open, site }) => {
    const page = await open(site.alice)
    await goTo(page, 'WhatsApp')
    await page.getByRole('button', { name: 'Show QR code' }).click()
    await expect(page.getByText('Connecting to WhatsApp…')).toBeVisible()
    expect(site.network.runs).toMatchObject([{ userId: site.alice.id }])
    await site.whatsapp.updateState(site.alice.id, (s) => ({ ...s, qr: '<svg viewBox="0 0 1 1"></svg>' }))
    await expect(page.locator('.qr svg')).toBeVisible({ timeout: 10_000 })
    await page.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByRole('button', { name: 'Show QR code' })).toBeVisible()
  })

  test('works with a pairing code', async ({ open, site }) => {
    const page = await open(site.alice)
    await goTo(page, 'WhatsApp')
    await page.getByLabel('Link with phone number').check()
    await page.getByPlaceholder(/^Phone number/).fill('123')
    await page.getByRole('button', { name: 'Get pairing code' }).click()
    await expect(page.locator('.error')).toContainText('Enter the phone number with country code')
    await page.getByPlaceholder(/^Phone number/).fill('+49 151 12345678')
    await page.getByRole('button', { name: 'Get pairing code' }).click()
    await expect(page.getByText('Connecting to WhatsApp…')).toBeVisible()
    await site.whatsapp.updateState(site.alice.id, (s) => ({ ...s, pairingCode: 'ABCD1234' }))
    await expect(page.locator('.pairing-code')).toHaveText('ABCD-1234', { timeout: 10_000 })
  })

  test('ends with a click, after asking', async ({ open, site }) => {
    await link(site)
    const page = await open(site.alice)
    await goTo(page, 'WhatsApp')
    await expect(page.locator('.whatsapp-bar')).toContainText('Alice +491701')
    const asked = onConfirm(page)
    await page.getByRole('button', { name: 'Unlink' }).click()
    expect(await asked).toContain('deletes all WhatsApp media stored here')
    await expect(page.getByText('Unlinking and deleting your WhatsApp media…')).toBeVisible()
    expect((await site.whatsapp.getState(site.alice.id)).state.phase).toBe('unlinking')
  })
})

test('the list can be narrowed to a chat', async ({ open, site, browserName }) => {
  // Known bug: scrollIntoView returns a promise in newer Chromes, and ChatPicker hands it to
  // React as an effect's cleanup, so closing the picker takes the whole page down.
  test.fail(browserName === 'chromium')
  await link(site)
  await store(site, [{}, { chat: GROUP }, { chat: GROUP }])
  const page = await open(site.alice)
  await goTo(page, 'WhatsApp')
  await expect(tiles(page)).toHaveCount(3)
  await page.getByRole('button', { name: 'All chats' }).click()
  await page.getByRole('dialog').getByRole('button', { name: /^Family/ }).click()
  await expect(tiles(page)).toHaveCount(2)
})

test('the list can be narrowed to a kind, and to statuses', async ({ open, site }) => {
  await link(site)
  await store(site, [{}, { kind: 'audio', type: 'audio/ogg' }])
  const page = await open(site.alice)
  await goTo(page, 'WhatsApp')
  await expect(tiles(page)).toHaveCount(2)
  await page.getByLabel('Filter by kind').selectOption('image')
  await expect(tiles(page)).toHaveCount(1)
  await page.getByRole('button', { name: 'Statuses' }).click()
  await expect(page.getByText('None of your contacts has posted')).toBeVisible()
})

test('an item that failed can be asked for again', async ({ open, site }) => {
  await link(site)
  await store(site, [{ state: 'failed', reason: 'error', caption: 'Look' }])
  const page = await open(site.alice)
  await goTo(page, 'WhatsApp')
  await tiles(page).click()
  await expect(page.locator('.caption')).toHaveText('Look')
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByText('Asked for it again.')).toBeVisible()
  expect((await site.whatsapp.getState(site.alice.id)).state.retry).toEqual([itemId(1)])
})

test.describe('into My media', () => {
  test('go the selected items, each once', async ({ open, site }) => {
    await link(site)
    await store(site, [{}, {}, { kind: 'audio', type: 'audio/ogg' }])
    const page = await open(site.alice)
    await goTo(page, 'WhatsApp')
    await page.getByRole('button', { name: 'Select' }).click()
    for (let n = 0; n < 3; n++) await tiles(page).nth(n).click({ force: true })
    await expect(page.getByText('2 selected')).toBeVisible()
    await page.getByRole('button', { name: 'Add 2 to My media' }).click()
    await expect(page.getByText('Added 2 items to My media.')).toBeVisible()
    await tiles(page).first().click()
    await expect(page.getByText('In My media', { exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await goTo(page, 'My media')
    await expect(tiles(page)).toHaveCount(2)
    expect(await site.mediaIds(site.alice)).toHaveLength(2)
  })

  test('goes an item that is labelled', async ({ open, site }) => {
    await link(site)
    await store(site, [{}])
    await site.createLabel(site.alice, 'Family')
    const page = await open(site.alice)
    await goTo(page, 'WhatsApp')
    await tiles(page).click()
    await isDrawn(page, '.lightbox figure img')
    await page.getByRole('button', { name: 'Add label' }).click()
    await page.getByRole('checkbox', { name: 'Family' }).click()
    await page.getByRole('button', { name: 'Apply' }).click()
    await expect(page.locator('.chip')).toHaveText(['Family'])
    const [label] = await site.labelsOf(site.alice)
    expect(label.items.map((i) => i.mediaId)).toEqual(await site.mediaIds(site.alice))
  })
})

test.describe('sending', () => {
  async function select(site: Site, open: (person: Site['alice']) => Promise<import('@playwright/test').Page>) {
    const bytes = Uint8Array.from(await readFile(file('photo.jpg')))
    const older = await site.upload(site.alice, { name: 'older.jpg', bytes })
    const newer = await site.upload(site.alice, { name: 'newer.jpg', bytes })
    const page = await open(site.alice)
    await page.getByRole('button', { name: 'Select' }).click()
    await page.getByTitle('older.jpg').click()
    await page.getByTitle('newer.jpg').click()
    return { page, ids: [newer.id, older.id] }
  }
  const queued = (site: Site) => site.whatsapp.listSends(site.alice.id, 60 * 60 * 1000)

  test('queues the items with a caption, and follows what becomes of them', async ({ open, site }) => {
    await link(site)
    const { page, ids } = await select(site, open)
    await page.getByRole('button', { name: 'WhatsApp…' }).click()
    const picker = page.getByRole('dialog', { name: 'Send to WhatsApp' })
    await picker.getByPlaceholder('Caption (optional, goes on the first item)').fill('Look at this')
    await picker.getByRole('searchbox').fill('mu')
    await picker.getByRole('button', { name: 'Mum' }).click()
    await expect(page.getByText('Posting 2 items with a caption to Mum — waiting for your WhatsApp connection')).toBeVisible()
    const [request] = await queued(site)
    // In the order of the gallery, not of the clicks.
    expect(request).toMatchObject({ chat: MUM, text: 'Look at this', media: ids.map((id) => ({ id })) })

    const done = (change: Partial<SendRequest>) => site.whatsapp.putSend(site.alice.id, { ...request, ...change })
    await done({ state: 'sending' })
    await expect(page.getByText('Posting 2 items with a caption to Mum…')).toBeVisible()
    await done({ state: 'failed', error: 'WhatsApp refused the message', results: [{ name: 'a', sent: true }, { name: 'b', sent: false }] })
    await expect(page.getByText('Posted 1 of 2 items with a caption to Mum · WhatsApp refused the message')).toBeVisible()
    await page.getByRole('button', { name: 'Dismiss' }).click()
    await expect(page.locator('ul.posts')).toHaveCount(0)
  })

  test('takes a number that is in no chat', async ({ open, site }) => {
    await link(site)
    const { page } = await select(site, open)
    await page.getByRole('button', { name: 'WhatsApp…' }).click()
    await page.getByRole('searchbox').fill('+49 170 9999999')
    await page.getByRole('button', { name: 'Send to +491709999999' }).click()
    await expect(page.locator('ul.posts')).toContainText('to +491709999999')
    expect((await queued(site)).map((r) => r.chat)).toEqual(['491709999999@s.whatsapp.net'])
  })

  test('is not offered without a link', async ({ open, site }) => {
    const { page } = await select(site, open)
    await expect(page.getByRole('button', { name: 'Label…' })).toBeEnabled()
    await expect(page.getByRole('button', { name: 'WhatsApp…' })).toHaveCount(0)
  })
})
