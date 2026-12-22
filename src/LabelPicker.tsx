import { useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { MAX_LABEL_NAME } from '../shared/labels'
import { ownerLabel, type MediaOwner } from '../shared/media'
import { useVisibleArea } from './useVisibleArea'

type State = 'all' | 'some' | 'none'

/** A label as the picker shows it: with its owner, where more than one owner's labels are listed. */
export interface PickLabel {
  id: string
  name: string
  owner?: MediaOwner
  items: { mediaId: string; owner?: string }[]
}

/** A piece of media as the picker shows it: with its uploader, where that is not obvious. */
export interface PickMedia {
  id: string
  owner?: string
}

/** One label the picker would change: what to put on, and what to take off. */
export interface LabelChange {
  label: PickLabel
  add: PickMedia[]
  remove: PickMedia[]
}

export interface LabelChanges {
  changes: LabelChange[]
  /** Names of new labels to create for all of the media, where the caller allows it. */
  create: string[]
}

const sameName = (a: string, b: string) => a.toLocaleLowerCase() === b.toLocaleLowerCase()
/** How a piece of media is named: by its uploader as well as id, where there is one. */
const mediaKey = (media: PickMedia) => `${media.owner ?? ''}/${media.id}`
/** How a label is named, so that the labels of two owners stay apart. */
const labelKey = (label: PickLabel) => `${label.owner?.id ?? ''}/${label.id}`
/** Which media a labelled item names, on the same terms as `mediaKey`. */
const itemKey = (item: { mediaId: string; owner?: string }) => `${item.owner ?? ''}/${item.mediaId}`

/**
 * Sets the labels of one or more media items. A label that some but not all of them
 * carry shows as mixed and stays untouched unless it is clicked.
 *
 * One field finds labels; the caller decides whether a name that matches none may also
 * name a new one. Labels the media already carry come first, so what is set shows
 * without scrolling or searching. Labels of the same name from different owners are
 * told apart by their owner.
 */
export function LabelPicker({
  labels,
  media,
  canCreate = true,
  error,
  onApply,
  onClose,
}: {
  labels: PickLabel[]
  media: PickMedia[]
  /** Whether a typed name that matches no label may create one. */
  canCreate?: boolean
  error?: string
  onApply: (changes: LabelChanges) => Promise<void>
  onClose: () => void
}) {
  const initial = useMemo(() => {
    const states = new Map<string, State>()
    for (const label of labels) {
      const on = new Set(label.items.map(itemKey))
      const count = media.filter((ref) => on.has(mediaKey(ref))).length
      states.set(labelKey(label), count === 0 ? 'none' : count === media.length ? 'all' : 'some')
    }
    return states
  }, [labels, media])
  // Ordered by the initial state, not the current one, so rows don't jump when clicked.
  // The sort is stable and labels come sorted by name.
  const ordered = useMemo(
    () => [...labels].sort((a, b) => Number(initial.get(labelKey(a)) === 'none') - Number(initial.get(labelKey(b)) === 'none')),
    [labels, initial],
  )
  // Several owners may have a label of the same name, so those carry their owner along.
  const shared = useMemo(() => {
    const names = new Map<string, number>()
    for (const label of labels) {
      const name = label.name.toLocaleLowerCase()
      names.set(name, (names.get(name) ?? 0) + 1)
    }
    return (label: PickLabel) => (names.get(label.name.toLocaleLowerCase()) ?? 0) > 1
  }, [labels])
  const [states, setStates] = useState(initial)
  const [created, setCreated] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const backdrop = useRef<HTMLDivElement>(null)
  useVisibleArea(backdrop)
  // A touch screen would open its keyboard over half of the list.
  const [finePointer] = useState(() => matchMedia('(pointer: fine)').matches)

  // Labels created by an earlier, partly failed attempt aren't in `states` yet.
  const stateOf = (key: string) => states.get(key) ?? initial.get(key)
  const toggle = (key: string) =>
    setStates((current) => {
      const next = new Map(current)
      // Mixed goes to all first: labelling the rest is the more common wish.
      next.set(key, stateOf(key) === 'all' ? 'none' : 'all')
      return next
    })

  const toCreate = created.filter((name) => !labels.some((l) => sameName(l.name, name)))
  const wanted = query.trim()
  const matches = (name: string) => name.toLocaleLowerCase().includes(wanted.toLocaleLowerCase())
  const shown = ordered.filter((l) => matches(l.name))
  const canName = canCreate && !!wanted && ![...labels.map((l) => l.name), ...toCreate].some((name) => sameName(name, wanted))
  const changed = labels.some((l) => stateOf(labelKey(l)) !== initial.get(labelKey(l))) || toCreate.length > 0

  function create() {
    setCreated((names) => [...names, wanted])
    setQuery('')
  }

  // Enter picks the label typed or the only one left, or creates one if none matches.
  // It never applies, since the field is meant for picking.
  function onQueryKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== 'Enter') return
    e.preventDefault()
    if (!wanted) return
    const target = shown.find((l) => sameName(l.name, wanted)) ?? (shown.length === 1 ? shown[0] : undefined)
    if (target) toggle(labelKey(target))
    else if (canName && shown.length === 0) create()
    else return
    setQuery('')
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    const changes: LabelChanges = { changes: [], create: toCreate }
    for (const label of labels) {
      const key = labelKey(label)
      const state = stateOf(key)
      if (state === initial.get(key)) continue
      const on = new Set(label.items.map(itemKey))
      const add = state === 'all' ? media.filter((ref) => !on.has(mediaKey(ref))) : []
      const remove = state === 'none' ? media.filter((ref) => on.has(mediaKey(ref))) : []
      if (add.length || remove.length) changes.changes.push({ label, add, remove })
    }
    setBusy(true)
    try {
      await onApply(changes)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="dialog-backdrop" ref={backdrop} onClick={onClose}>
      <form className="dialog picker" onSubmit={submit} onClick={(e) => e.stopPropagation()} aria-label="Labels">
        <h2>Labels for {media.length === 1 ? 'this item' : `${media.length} items`}</h2>
        {!canCreate && <p className="muted">Any label, whoever owns it. A name used by more than one shows its owner.</p>}
        <input
          type="search"
          placeholder={canCreate ? (labels.length ? 'Find or create a label' : 'Name a new label') : 'Find a label'}
          aria-label={canCreate ? 'Find or create a label' : 'Find a label'}
          value={query}
          maxLength={MAX_LABEL_NAME}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onQueryKey}
          autoFocus={finePointer}
        />
        <ul>
          {toCreate.filter(matches).map((name) => (
            <li key={`new:${name}`}>
              <label>
                <input type="checkbox" checked onChange={() => setCreated((names) => names.filter((n) => n !== name))} />
                <span className="name">{name}</span>
                <span className="tag">new</span>
              </label>
            </li>
          ))}
          {shown.map((label) => {
            const key = labelKey(label)
            const state = stateOf(key)
            return (
              <li key={key}>
                <label>
                  <input
                    type="checkbox"
                    checked={state === 'all'}
                    ref={(el) => {
                      if (el) el.indeterminate = state === 'some'
                    }}
                    onChange={() => toggle(key)}
                  />
                  <span className="name">{label.name}</span>
                  {shared(label) && label.owner && <span className="tag">{ownerLabel(label.owner)}</span>}
                </label>
              </li>
            )
          })}
          {canName && (
            <li>
              <button type="button" className="create" onClick={create}>
                <span aria-hidden="true">+</span>
                <span className="name">Create “{wanted}”</span>
              </button>
            </li>
          )}
          {!labels.length && !toCreate.length && !wanted && <li className="muted">No labels yet.</li>}
        </ul>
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
