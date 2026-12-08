import { useMemo, useState, type FormEvent } from 'react'
import { MAX_LABEL_NAME, type Label } from '../shared/labels'
import { ownerLabel, type MediaOwner } from '../shared/media'

type State = 'all' | 'some' | 'none'

export interface LabelChanges {
  /** Label id → media ids to add or remove. */
  add: Map<string, string[]>
  remove: Map<string, string[]>
  /** A new label to create for all of the media. */
  create?: string
}

/**
 * Sets the labels of one or more media items. A label that some but not all of them
 * carry shows as mixed and stays untouched unless it is clicked.
 */
export function LabelPicker({
  labels,
  mediaIds,
  owner,
  error,
  onApply,
  onClose,
}: {
  labels: Label[]
  mediaIds: string[]
  /** Whose labels these are, when an admin labels someone else's media. */
  owner?: MediaOwner
  error?: string
  onApply: (changes: LabelChanges) => Promise<void>
  onClose: () => void
}) {
  const initial = useMemo(() => {
    const states = new Map<string, State>()
    for (const label of labels) {
      const on = new Set(label.items.map((item) => item.mediaId))
      const count = mediaIds.filter((id) => on.has(id)).length
      states.set(label.id, count === 0 ? 'none' : count === mediaIds.length ? 'all' : 'some')
    }
    return states
  }, [labels, mediaIds])
  const [states, setStates] = useState(initial)
  const [newName, setNewName] = useState('')
  const [filter, setFilter] = useState('')
  const [busy, setBusy] = useState(false)

  const toggle = (id: string) =>
    setStates((current) => {
      const next = new Map(current)
      // Mixed goes to all first: labelling the rest is the more common wish.
      next.set(id, current.get(id) === 'all' ? 'none' : 'all')
      return next
    })

  const shown = labels.filter((l) => l.name.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()))
  const changed = labels.some((l) => states.get(l.id) !== initial.get(l.id)) || !!newName.trim()

  async function submit(e: FormEvent) {
    e.preventDefault()
    const changes: LabelChanges = { add: new Map(), remove: new Map(), create: newName.trim() || undefined }
    for (const label of labels) {
      const state = states.get(label.id)
      if (state === initial.get(label.id)) continue
      const on = new Set(label.items.map((item) => item.mediaId))
      if (state === 'all') changes.add.set(label.id, mediaIds.filter((id) => !on.has(id)))
      if (state === 'none') changes.remove.set(label.id, mediaIds.filter((id) => on.has(id)))
    }
    setBusy(true)
    try {
      await onApply(changes)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="dialog-backdrop" onClick={onClose}>
      <form className="dialog label-picker" onSubmit={submit} onClick={(e) => e.stopPropagation()} aria-label="Labels">
        <h2>Labels for {mediaIds.length === 1 ? 'this item' : `${mediaIds.length} items`}</h2>
        {owner && <p className="muted">Labels of {ownerLabel(owner)}, who uploaded {mediaIds.length === 1 ? 'it' : 'them'}</p>}
        {labels.length > 8 && (
          <input type="search" placeholder="Find a label" value={filter} onChange={(e) => setFilter(e.target.value)} autoFocus />
        )}
        <ul>
          {shown.map((label) => {
            const state = states.get(label.id)
            return (
              <li key={label.id}>
                <label>
                  <input
                    type="checkbox"
                    checked={state === 'all'}
                    ref={(el) => {
                      if (el) el.indeterminate = state === 'some'
                    }}
                    onChange={() => toggle(label.id)}
                  />
                  {label.name}
                </label>
              </li>
            )
          })}
          {labels.length === 0 && <li className="muted">No labels yet.</li>}
        </ul>
        <label className="new-label">
          New label
          <input
            value={newName}
            maxLength={MAX_LABEL_NAME}
            placeholder="e.g. Holidays 2026"
            onChange={(e) => setNewName(e.target.value)}
            autoFocus={labels.length <= 8}
          />
        </label>
        {error && <p className="error">{error}</p>}
        <div className="actions">
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={!changed || busy}>
            {busy ? 'Saving…' : 'Apply'}
          </button>
        </div>
      </form>
    </div>
  )
}
