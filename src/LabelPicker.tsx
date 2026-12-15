import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type RefObject } from 'react'
import { MAX_LABEL_NAME, type Label } from '../shared/labels'
import { ownerLabel, type MediaOwner } from '../shared/media'

type State = 'all' | 'some' | 'none'

export interface LabelChanges {
  /** Label id → media ids to add or remove. */
  add: Map<string, string[]>
  remove: Map<string, string[]>
  /** Names of new labels to create for all of the media. */
  create: string[]
}

const sameName = (a: string, b: string) => a.toLocaleLowerCase() === b.toLocaleLowerCase()

/**
 * Sets the labels of one or more media items. A label that some but not all of them
 * carry shows as mixed and stays untouched unless it is clicked.
 *
 * One field both finds labels and names new ones. Labels the media already carry
 * come first, so what is set shows without scrolling or searching.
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
  // Ordered by the initial state, not the current one, so rows don't jump when clicked.
  // The sort is stable and labels come sorted by name.
  const ordered = useMemo(
    () => [...labels].sort((a, b) => Number(initial.get(a.id) === 'none') - Number(initial.get(b.id) === 'none')),
    [labels, initial],
  )
  const [states, setStates] = useState(initial)
  const [created, setCreated] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const backdrop = useRef<HTMLDivElement>(null)
  useVisibleArea(backdrop)
  // A touch screen would open its keyboard over half of the list.
  const [finePointer] = useState(() => matchMedia('(pointer: fine)').matches)

  // Labels created by an earlier, partly failed attempt aren't in `states` yet.
  const stateOf = (id: string) => states.get(id) ?? initial.get(id)
  const toggle = (id: string) =>
    setStates((current) => {
      const next = new Map(current)
      // Mixed goes to all first: labelling the rest is the more common wish.
      next.set(id, stateOf(id) === 'all' ? 'none' : 'all')
      return next
    })

  const toCreate = created.filter((name) => !labels.some((l) => sameName(l.name, name)))
  const wanted = query.trim()
  const matches = (name: string) => name.toLocaleLowerCase().includes(wanted.toLocaleLowerCase())
  const shown = ordered.filter((l) => matches(l.name))
  const canCreate = !!wanted && ![...labels.map((l) => l.name), ...toCreate].some((name) => sameName(name, wanted))
  const changed = labels.some((l) => stateOf(l.id) !== initial.get(l.id)) || toCreate.length > 0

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
    if (target) toggle(target.id)
    else if (canCreate && shown.length === 0) create()
    else return
    setQuery('')
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    const changes: LabelChanges = { add: new Map(), remove: new Map(), create: toCreate }
    for (const label of labels) {
      const state = stateOf(label.id)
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
    <div className="dialog-backdrop" ref={backdrop} onClick={onClose}>
      <form className="dialog label-picker" onSubmit={submit} onClick={(e) => e.stopPropagation()} aria-label="Labels">
        <h2>Labels for {mediaIds.length === 1 ? 'this item' : `${mediaIds.length} items`}</h2>
        {owner && <p className="muted">Labels of {ownerLabel(owner)}, who uploaded {mediaIds.length === 1 ? 'it' : 'them'}</p>}
        <input
          type="search"
          placeholder={labels.length ? 'Find or create a label' : 'Name a new label'}
          aria-label="Find or create a label"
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
            const state = stateOf(label.id)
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
                  <span className="name">{label.name}</span>
                </label>
              </li>
            )
          })}
          {canCreate && (
            <li>
              <button type="button" className="create" onClick={create}>
                <span aria-hidden="true">+</span>
                <span className="name">Create “{wanted}”</span>
              </button>
            </li>
          )}
          {!labels.length && !toCreate.length && !wanted && <li className="muted">No labels yet. Type a name to create one.</li>}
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

/**
 * Keeps the element within the part of the page that is actually on screen. An
 * on-screen keyboard shrinks only the visual viewport on iOS (and on Android by
 * default), so neither `vh` nor `dvh` keeps a dialog clear of it.
 */
function useVisibleArea(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const viewport = window.visualViewport
    const el = ref.current
    if (!viewport || !el) return
    const fit = () => {
      el.style.top = `${viewport.offsetTop}px`
      el.style.height = `${viewport.height}px`
    }
    fit()
    viewport.addEventListener('resize', fit)
    viewport.addEventListener('scroll', fit)
    return () => {
      viewport.removeEventListener('resize', fit)
      viewport.removeEventListener('scroll', fit)
    }
  }, [ref])
}
