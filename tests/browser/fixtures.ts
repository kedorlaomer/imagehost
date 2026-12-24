import { test as base, expect, type BrowserContext, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createServer } from 'vite'
import type { Person } from '../support/site'
import { APP, file } from './prepare'

export { expect, file }
export { MB } from './prepare'
export type Site = typeof import('../support/browser-site')

interface Fixtures {
  /** The site, empty but for the accounts of alice, bob and admin. Runs in this process. */
  site: Site
  /** Opens the site signed in as somebody. */
  open: (person: Person, path?: string) => Promise<Page>
}

/** Signs a browser in without the form. */
export async function signIn(context: BrowserContext, site: Site, person: Person, url: string): Promise<void> {
  const { access_token, refresh_token } = site.identity.login(person)
  await context.addCookies([
    { name: 'nf_jwt', value: access_token, url },
    { name: 'nf_refresh', value: refresh_token, url },
  ])
}

export const test = base.extend<Fixtures, { server: { site: Site; url: string } }>({
  server: [
    async ({}, use) => {
      const root = join(import.meta.dirname, '../..')
      const vite = await createServer({ root, configFile: false, appType: 'custom', logLevel: 'error', server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true } })
      const site = (await vite.ssrLoadModule('/tests/support/browser-site.ts')) as Site
      const [key, cert] = [await readFile(file('key.pem'), 'utf8'), await readFile(file('cert.pem'), 'utf8')]
      await use({ site, url: await site.start({ app: APP, key, cert }) })
      await site.stop()
      await vite.close()
    },
    { scope: 'worker', timeout: 60_000 },
  ],
  baseURL: async ({ server }, use) => use(server.url),
  site: async ({ server }, use) => {
    await server.site.reset()
    await use(server.site)
    expect(server.site.failures, 'errors thrown in functions').toEqual([])
  },
  page: async ({ page, site: _ }, use) => {
    const errors: string[] = []
    page.on('pageerror', (e) => {
      // How Identity's client leaves the page for Google.
      if (e.message !== 'Redirecting to OAuth provider') errors.push(e.message)
    })
    await use(page)
    expect(errors, 'errors thrown in the page').toEqual([])
  },
  open: async ({ context, page, site, server }, use) =>
    use(async (person, path = '/') => {
      await signIn(context, site, person, server.url)
      await page.goto(path)
      await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
      return page
    }),
})

/** Goes to one of the tabs of the app. */
export const goTo = (page: Page, tab: string) => page.getByRole('navigation', { name: 'View', exact: true }).getByRole('button', { name: tab, exact: true }).click()

/** Chooses files as if with the Upload button. */
export const choose = (page: Page, ...names: string[]) => page.locator('input[type=file]').setInputFiles(names.map(file))

export const tiles = (page: Page) => page.locator('ul.grid .tile')

/** Answers the confirmation the next click asks for, and returns what it said. */
export function onConfirm(page: Page, accept = true): Promise<string> {
  return new Promise((resolve) =>
    page.once('dialog', async (dialog) => {
      const message = dialog.message()
      await (accept ? dialog.accept() : dialog.dismiss())
      resolve(message)
    }),
  )
}

/** Whether a picture has really been loaded and drawn. */
export const isDrawn = (page: Page, selector: string) =>
  expect.poll(() => page.locator(selector).first().evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true)
