// Checks that a deployed site is up and turns strangers away. Changes nothing on it.
//
// Usage: node scripts/smoke.mjs <base-url>

const base = process.argv[2]
if (!base) {
  console.error('usage: node scripts/smoke.mjs <base-url>')
  process.exit(2)
}

let failed = 0
async function check(what, path, init, expected) {
  try {
    const res = await fetch(base + path, init)
    const problem = await expected(res)
    if (problem) throw new Error(problem)
    console.log(`  ok  ${what}`)
  } catch (e) {
    failed++
    console.error(`  FAILED  ${what}: ${e.message}`)
  }
}
const status = (wanted) => (res) => (res.status === wanted ? null : `expected ${wanted}, got ${res.status}`)

const id = '0'.repeat(32)
const evil = { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' }
await check('the app is served', '/', {}, async (res) => ((await res.text()).includes('id="root"') ? null : 'no app in the page'))
await check('its script is served', '/album.js', {}, (res) => (res.headers.get('content-type')?.includes('javascript') ? null : 'not a script'))
await check('media needs a login', '/api/media', {}, status(401))
await check('so does WhatsApp', '/api/whatsapp/status', {}, status(401))
await check('so does the admin view', '/api/admin/media', {}, status(401))
await check('an unknown album is not found', `/albums/${id}`, {}, status(404))
await check('an unknown feed is not found', `/feeds/${id}`, {}, status(404))
await check('uploads from other sites are refused', '/api/uploads', evil, status(403))
await check('anonymous ones too', '/api/anonymous/uploads', evil, status(403))
if (failed) process.exit(1)
