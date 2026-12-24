import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest'
import { resetSite, startSite, stopSite } from './site'

// What the sync run does with a connection is not the API's business, and Baileys is slow to load.
vi.mock('../../netlify/lib/whatsapp/sync', () => ({ run: vi.fn(async () => {}), newRunId: () => 'test-run' }))

beforeAll(startSite)
beforeEach(resetSite)
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})
afterAll(stopSite)
