import { useCallback, useEffect, useState } from 'react'
import {
  MAX_ITEMS_PER_REQUEST,
  type AdminLabel,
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

/** Adds or removes any number of items, in as many requests as the server's limit needs. */
async function changeItems(id: string, { add = [], remove = [] }: UpdateLabelItemsRequest): Promise<Label> {
  let label: Label | undefined
  for (let i = 0; i === 0 || i < Math.max(add.length, remove.length); i += MAX_ITEMS_PER_REQUEST) {
    const request = { add: add.slice(i, i + MAX_ITEMS_PER_REQUEST), remove: remove.slice(i, i + MAX_ITEMS_PER_REQUEST) }
    label = await api<Label>(`/api/labels/${id}/items`, send('POST', request))
  }
  return label!
}

export const labelApi = {
  list: async () => (await api<{ labels: Label[] }>('/api/labels')).labels,
  create: (request: CreateLabelRequest) => api<Label>('/api/labels', send('POST', request)),
  update: (id: string, request: UpdateLabelRequest) => api<Label>(`/api/labels/${id}`, send('PATCH', request)),
  remove: (id: string) => api<void>(`/api/labels/${id}`, send('DELETE')),
  items: changeItems,
  publish: (id: string, kind: PublicationKind, request: PublicationRequest) =>
    api<Label>(`/api/labels/${id}/publications/${kind}`, send('PUT', request)),
  unpublish: (id: string, kind: PublicationKind) => api<void>(`/api/labels/${id}/publications/${kind}`, send('DELETE')),
  rotateToken: (id: string, kind: PublicationKind) => api<Label>(`/api/labels/${id}/publications/${kind}/rotate-token`, send('POST')),
}

const adminLabelUrl = (label: AdminLabel) => `/api/admin/labels/${encodeURIComponent(label.owner.id)}/${label.id}`

export const adminLabelApi = {
  list: async () => (await api<{ labels: AdminLabel[] }>('/api/admin/labels')).labels,
  remove: (label: AdminLabel) => api<void>(adminLabelUrl(label), send('DELETE')),
  setEnabled: (label: AdminLabel, kind: PublicationKind, enabled: boolean) =>
    api<Label>(`${adminLabelUrl(label)}/publications/${kind}`, send('PUT', { enabled })),
  unpublish: (label: AdminLabel, kind: PublicationKind) => api<void>(`${adminLabelUrl(label)}/publications/${kind}`, send('DELETE')),
}

/** The signed-in user's labels, kept in step with every change made through `run`. */
export function useLabels(enabled = true) {
  const [labels, setLabels] = useState<Label[] | null>(null)
  const [error, setError] = useState<string>()

  const reload = useCallback(async () => {
    if (!enabled) return
    try {
      setLabels(await labelApi.list())
      setError(undefined)
    } catch (e) {
      setError((e as Error).message)
    }
  }, [enabled])

  useEffect(() => {
    reload()
  }, [reload])

  /** Runs a change; a returned label replaces the stored one. Errors land in `error`. */
  const run = useCallback(
    async (change: () => Promise<Label | void>, { removed }: { removed?: string } = {}): Promise<Label | undefined> => {
      try {
        const label = await change()
        setError(undefined)
        setLabels((list) => {
          let next = (list ?? []).filter((l) => l.id !== removed)
          if (label) next = next.some((l) => l.id === label.id) ? next.map((l) => (l.id === label.id ? label : l)) : [...next, label]
          return next.sort((a, b) => a.name.localeCompare(b.name))
        })
        return label ?? undefined
      } catch (e) {
        setError((e as Error).message)
        return undefined
      }
    },
    [],
  )

  return { labels, error, setError, reload, run }
}
