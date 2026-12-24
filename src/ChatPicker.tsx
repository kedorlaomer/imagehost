import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { jidLabel, type WhatsAppChat } from '../shared/whatsapp'
import { useVisibleArea } from './useVisibleArea'

export const chatName = (chat: WhatsAppChat) => chat.name || jidLabel(chat.jid, {})

/**
 * Picks the chat whose media the WhatsApp tab shows, or all chats. Laid out like the
 * label picker: one field finds a chat by name or number, and a click picks it.
 * Chats come ordered by their latest media.
 */
export function ChatPicker({
  chats,
  current,
  onPick,
  onClose,
}: {
  chats: WhatsAppChat[]
  /** JID of the chat shown now, or '' for all chats. */
  current: string
  onPick: (jid: string) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const backdrop = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLUListElement>(null)
  useVisibleArea(backdrop)
  // The chat shown now is in view when the list opens.
  // In braces, because newer Chromes return a promise, which React would take for a cleanup.
  useEffect(() => {
    list.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
  }, [])
  // A touch screen would open its keyboard over half of the list.
  const [finePointer] = useState(() => matchMedia('(pointer: fine)').matches)

  const wanted = query.trim().toLocaleLowerCase()
  // A number matches however it is written: “+49 151 …”, “0151…” and so on.
  const digits = wanted.replace(/[\s()+-]/g, '').replace(/^0+/, '')
  const matches = (chat: WhatsAppChat) =>
    chatName(chat).toLocaleLowerCase().includes(wanted) || (/^\d+$/.test(digits) && chat.jid.split('@')[0].includes(digits))
  const shown = chats.filter(matches)

  // Enter picks the only chat left, so typing a few letters and Enter is enough.
  function onQueryKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== 'Enter') return
    e.preventDefault()
    if (wanted && shown.length === 1) onPick(shown[0].jid)
  }

  const row = (jid: string, name: string, count?: number) => (
    <li key={jid || 'all'}>
      <button
        type="button"
        aria-current={jid === current ? 'true' : undefined}
        onClick={() => onPick(jid)}
      >
        <span aria-hidden="true">{jid === current ? '✓' : ''}</span>
        <span className="name">{name}</span>
        {count !== undefined && <span className="muted">{count}</span>}
      </button>
    </li>
  )

  return (
    <div className="dialog-backdrop" ref={backdrop} onClick={onClose}>
      <div
        className="dialog picker"
        role="dialog"
        aria-label="Chats"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.key === 'Escape' && onClose()}
      >
        <h2>Show media of</h2>
        <input
          type="search"
          placeholder="Find a chat"
          aria-label="Find a chat"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onQueryKey}
          autoFocus={finePointer}
        />
        <ul ref={list}>
          {!wanted && row('', 'All chats', chats.reduce((sum, c) => sum + c.count, 0))}
          {shown.map((c) => row(c.jid, chatName(c), c.count))}
          {wanted && shown.length === 0 && <li className="muted">No chat matches “{query.trim()}”.</li>}
        </ul>
        <div className="actions">
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  )
}
