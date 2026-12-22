import type { Config } from '@netlify/functions'
import { requireAdmin } from '../lib/http'
import { listLabelChoices } from '../lib/label-api'

// Every label of every user, so that an admin can label any media with any label on the
// All media tab. Each one names its owner, so labels of the same name can be told apart.
export default async () => {
  const user = await requireAdmin()
  if (user instanceof Response) return user
  return listLabelChoices()
}

export const config: Config = {
  path: '/api/admin/label-choices',
  method: 'GET',
}
