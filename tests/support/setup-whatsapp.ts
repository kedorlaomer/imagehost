import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest'
import { resetSite, startSite, stopSite } from './site'
import { endRuns, resetWhatsApp } from './whatsapp'

vi.mock('baileys', async (original) => ({ ...(await original<object>()), default: (await import('./fake-socket')).makeWASocket }))

beforeAll(startSite)
beforeEach(() => {
  resetSite()
  resetWhatsApp()
})
afterEach(async () => {
  await endRuns()
  vi.useRealTimers()
  vi.restoreAllMocks()
})
afterAll(stopSite)
