import type { Config } from '@netlify/functions'
import { json, requireUser } from '../lib/http'
import { listReadyRecords, recordPrefix } from '../lib/storage'

export default async () => {
  const user = await requireUser()
  if (user instanceof Response) return user

  const records = await listReadyRecords(recordPrefix(user.id))
  return json({ items: records.map(({ record }) => record) })
}

export const config: Config = {
  path: '/api/media',
  method: 'GET',
}
