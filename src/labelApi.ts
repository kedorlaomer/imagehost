import { useCallback, useEffect, useState } from 'react'
import {
  MAX_ITEMS_PER_REQUEST,
  type AdminLabel,
  type AdminLabelChange,
  type AdminLabelChoice,
  type CreateLabelRequest,
  type Label,
  type PublicationKind,
  type PublicationRequest,
  type UpdateLabelItemsRequest,
  type UpdateLabelRequest,
} from '../shared/labels'

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers: init.body ? { 'content-type': 'application/json', ...init.headers } : init.headers,
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error(body.error ?? `${init.method ?? 'GET'} ${path} failed (${res.status})`)
  }
  return res.status === 204 ? (undefined as T) : res.json()
}

const send = (method: string, body?: unknown): RequestInit => ({ method, body: body === undefined ? undefined : JSON.stringify(body) })

/**
 * The label routes for one owner: the signed-in user's own, or (for admins) anyone's,
 * addressed by owner id. Only the admin overview (`adminLabelApi.list`) carries access tokens.
 */
function labelRoutes(owner?: string) {
  const base = owner ? `/api/admin/labels/${encodeURIComponent(owner)}` : '/api/labels'

  /** Adds or removes any number of items, in as many requests as the server's limit needs. */
  async function changeItems(id: string, { add = [], remove = [] }: UpdateLabelItemsRequest): Promise<Label> {
    let label: Label | undefined
    for (let i = 0; i === 0 || i < Math.max(add.length, remove.length); i += MAX_ITEMS_PER_REQUEST) {
      const request = { add: add.slice(i, i + MAX_ITEMS_PER_REQUEST), remove: remove.slice(i, i + MAX_ITEMS_PER_REQUEST) }
      label = await api<Label>(`${base}/${id}/items`, send('POST', request))
    }
    return label!
  }

  return {
    list: async () => (await api<{ labels: Label[] }>(base)).labels,
    create: (request: CreateLabelRequest) => api<Label>(base, send('POST', request)),
    items: changeItems,
  }
}

export const labelApi = {
  ...labelRoutes(),
  update: (id: string, request: UpdateLabelRequest) => api<Label>(`/api/labels/${id}`, send('PATCH', request)),
  remove: (id: string) => api<void>(`/api/labels/${id}`, send('DELETE')),
  publish: (id: string, kind: PublicationKind, request: PublicationRequest) =>
    api<Label>(`/api/labels/${id}/publications/${kind}`, send('PUT', request)),
  unpublish: (id: string, kind: PublicationKind) => api<void>(`/api/labels/${id}/publications/${kind}`, send('DELETE')),
  rotateToken: (id: string, kind: PublicationKind) => api<Label>(`/api/labels/${id}/publications/${kind}/rotate-token`, send('POST')),
}

/** Lists, creates and fills labels of the given owner, or of the signed-in user if none is given. */
export const labelApiFor = (owner?: string) => (owner ? labelRoutes(owner) : labelApi)

const adminLabelUrl = (label: AdminLabel) => `/api/admin/labels/${encodeURIComponent(label.owner.id)}/${label.id}`

export const adminLabelApi = {
  list: async () => (await api<{ labels: AdminLabel[] }>('/api/admin/labels')).labels,
  /** Every label of every user, for labelling any media with any label on All media. */
  choices: async () => (await api<{ labels: AdminLabelChoice[] }>('/api/admin/label-choices')).labels,
  /**
   * Puts media of any uploader on, or takes it off, labels of any user, in one request:
   * every change names its own media, so one round trip is all it takes.
   */
  setItems: (changes: AdminLabelChange[]) => api<Label>('/api/admin/label-items', send('POST', { changes })),
  remove: (label: AdminLabel) => api<void>(adminLabelUrl(label), send('DELETE')),
  setEnabled: (label: AdminLabel, kind: PublicationKind, enabled: boolean) =>
    api<Label>(`${adminLabelUrl(label)}/publications/${kind}`, send('PUT', { enabled })),
  unpublish: (label: AdminLabel, kind: PublicationKind) => api<void>(`${adminLabelUrl(label)}/publications/${kind}`, send('DELETE')),
}

/**
 * The labels of `owner` (an admin looking at someone else's media), or of the signed-in
 * user if none is given, kept in step with every change made through `run`. Switching
 * owner drops the old owner's labels at once, so they are never shown for the new one.
 */
export function useLabels(enabled = true, owner?: string) {
  const [state, setState] = useState<{ owner?: string; labels: Label[] | null }>({ owner, labels: null })
  const [error, setError] = useState<string>()
  const labels = state.owner === owner ? state.labels : null

  const reload = useCallback(async () => {
    if (!enabled) return
    try {
      const labels = await labelApiFor(owner).list()
      setState({ owner, labels })
      setError(undefined)
    } catch (e) {
      setError((e as Error).message)
    }
  }, [enabled, owner])

  useEffect(() => {
    reload()
  }, [reload])

  /** Runs a change; a returned label replaces the stored one. Errors land in `error`. */
  const run = useCallback(
    async (change: () => Promise<Label | void>, { removed }: { removed?: string } = {}): Promise<Label | undefined> => {
      try {
        const label = await change()
        setError(undefined)
        setState((current) => {
          if (current.owner !== owner) return current
          let next = (current.labels ?? []).filter((l) => l.id !== removed)
          if (label) next = next.some((l) => l.id === label.id) ? next.map((l) => (l.id === label.id ? label : l)) : [...next, label]
          return { owner, labels: next.sort((a, b) => a.name.localeCompare(b.name)) }
        })
        return label ?? undefined
      } catch (e) {
        setError((e as Error).message)
        return undefined
      }
    },
    [owner],
  )

  return { labels, error, setError, reload, run }
}

/**
 * Every label of every user, for the admin's picker on All media, where media of any
 * uploader can be labelled with any label. Kept in step by reloading after a change,
 * since one change may touch labels of more than one owner at once.
 */
export function useAdminLabels(enabled = true) {
  const [state, setState] = useState<{ labels: AdminLabelChoice[] | null }>({ labels: null })
  const [error, setError] = useState<string>()

  const reload = useCallback(async () => {
    if (!enabled) return
    try {
      setState({ labels: await adminLabelApi.choices() })
      setError(undefined)
    } catch (e) {
      setError((e as Error).message)
    }
  }, [enabled])

  useEffect(() => {
    reload()
  }, [reload])

  return { labels: state.labels, error, setError, reload }
}
