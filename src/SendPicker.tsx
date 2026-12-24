import { useRef, useState, type KeyboardEvent } from 'react'
import { MAX_OUTBOUND_TEXT, type WhatsAppChat } from '../shared/whatsapp'
import { chatName } from './ChatPicker'
import { useVisibleArea } from './useVisibleArea'

/**
 * Picks the chat a post goes to, laid out like the other pickers: one field finds a chat
 * by name or by number, and a click sends. A number that matches none of the user's chats
 * is offered as a number of its own, so somebody not in the chat list can be posted to
 * too — WhatsApp answers for whether that number has an account. What is typed below the
 * list goes along with the media, as the caption of the first item; it may be left out.
 */
export function SendPicker({
  chats,
  count,
  caption = '',
  captionable = true,
  onSend,
  onClose,
}: {
  chats: WhatsAppChat[]
  /** How much is going, for the heading. */
  count: number
  /** What the caption field starts with: the caption the media came with. */
  caption?: string
  /** Audio has no caption on WhatsApp, so there is no field for one. */
  captionable?: boolean
  /** Sends to a chat — a JID, or the digits of a number typed in — with the message. */
  onSend: (chat: string, message: string) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  /** What is said along with the media; it may be left out. */
  const [message, setMessage] = useState(caption.slice(0, MAX_OUTBOUND_TEXT))
  const backdrop = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLUListElement>(null)
  useVisibleArea(backdrop)
  // A touch screen would open its keyboard over half of the list.
  const [finePointer] = useState(() => matchMedia('(pointer: fine)').matches)

  const wanted = query.trim()
  const lower = wanted.toLocaleLowerCase()
  const digits = wanted.replace(/[\s()+-]/g, '')
  // Only a number of a length WhatsApp knows is worth offering as one.
  const typed = /^\d{7,15}$/.test(digits)
  const matches = (chat: WhatsAppChat) =>
    chatName(chat).toLocaleLowerCase().includes(lower) ||
    (typed && chat.jid.split('@')[0].replace(/\D/g, '').includes(digits))
  const shown = chats.filter(matches)

  // Enter sends to the only chat left, or to the number typed, so a few letters and Enter
  // are enough.
  function onQueryKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== 'Enter') return
    e.preventDefault()
    const text = message.trim()
    if (typed && shown.length === 0) onSend(digits, text)
    else if (shown.length === 1) onSend(shown[0].jid, text)
  }

  const row = (jid: string, name: string) => (
    <li key={jid}>
      <button type="button" onClick={() => onSend(jid, message.trim())}>
        <span className="name">{name}</span>
      </button>
    </li>
  )

  return (
    <div className="dialog-backdrop" ref={backdrop} onClick={onClose}>
      <div
        className="dialog picker"
        role="dialog"
        aria-label="Send to WhatsApp"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.key === 'Escape' && onClose()}
      >
        <h2>Send {count === 1 ? 'this item' : `${count} items`} to</h2>
        <input
          type="search"
          placeholder="Find a chat, or a number"
          aria-label="Find a chat, or a number"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onQueryKey}
          autoFocus={finePointer}
        />
        <ul ref={list}>
          {shown.map((c) => row(c.jid, chatName(c)))}
          {typed && shown.length === 0 && (
            <li>
              <button type="button" className="create" onClick={() => onSend(digits, message.trim())}>
                <span aria-hidden="true">+</span>
                <span className="name">Send to +{digits}</span>
              </button>
            </li>
          )}
          {!wanted && chats.length === 0 && <li className="muted">No chats of yours yet.</li>}
          {wanted && shown.length === 0 && !typed && <li className="muted">No chat matches “{wanted}”.</li>}
        </ul>
        {captionable && (
          <textarea
            value={message}
            maxLength={MAX_OUTBOUND_TEXT}
            placeholder={count === 1 ? 'Caption (optional)' : 'Caption (optional, goes on the first item)'}
            rows={2}
            onChange={(e) => setMessage(e.target.value)}
          />
        )}
        <div className="actions">
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  )
}