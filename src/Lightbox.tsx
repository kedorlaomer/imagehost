import { useEffect, useRef, type ReactNode, type TouchEvent } from 'react'

/** How far a finger has to travel sideways before a swipe counts as one. */
const SWIPE_PX = 48

/** A swipe has to be mostly sideways, or flicking up and down the caption would flip. */
const SIDEWAYS = 1.5

/** Where a swipe doesn't start: the player's own controls, and anything meant for a tap. */
const NO_SWIPE = 'a, button, video, audio, input, textarea, select'

/**
 * The lightbox every tab opens a media item in: the item itself is `children`, and
 * flipping through the list around it is written once, here.
 *
 * A swipe left or right flips on a touch screen, the ‹ › arrows flip with a mouse, and
 * the arrow keys do it wherever there is a keyboard. Escape closes.
 */
export function Lightbox({
  label,
  index,
  total,
  onStep,
  onClose,
  children,
}: {
  label: string
  /** Which of the `total` items is open, counting from 0, or -1 when that isn't known. */
  index: number
  total: number
  /** Steps one item back (-1) or forth (1); the two ends stay where they are. */
  onStep: (delta: 1 | -1) => void
  onClose: () => void
  children: ReactNode
}) {
  const flippable = total > 1 && index >= 0
  /** Where the finger went down, or null when a swipe may not start there. */
  const start = useRef<{ x: number; y: number; id: number } | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A dialog opened over the lightbox — labels, chat picker — has the keys meanwhile.
      if (document.querySelector('.dialog-backdrop')) return
      if (e.key === 'Escape') onClose()
      // The player keeps its arrow keys: on a video they seek, which is what was asked.
      else if (e.target instanceof Element && e.target.closest('video, audio')) return
      else if (!flippable) return
      else if (e.key === 'ArrowLeft') onStep(-1)
      else if (e.key === 'ArrowRight') onStep(1)
    }
    // On the way down, before a dialog has closed on the same Escape and can't be seen any more.
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [flippable, onStep, onClose])

  function onTouchStart(e: TouchEvent) {
    const touch = e.changedTouches[0]
    start.current =
      touch && !(e.target instanceof Element && e.target.closest(NO_SWIPE))
        ? { x: touch.clientX, y: touch.clientY, id: touch.identifier }
        : null
  }

  function onTouchEnd(e: TouchEvent) {
    const from = start.current
    const touch = e.changedTouches[0]
    start.current = null
    if (!from || !touch || touch.identifier !== from.id || !flippable) return
    const dx = touch.clientX - from.x
    const dy = touch.clientY - from.y
    if (Math.abs(dx) < SWIPE_PX || Math.abs(dx) < Math.abs(dy) * SIDEWAYS) return
    onStep(dx < 0 ? 1 : -1)
  }

  return (
    <div
      className="lightbox"
      role="dialog"
      aria-label={label}
      onClick={onClose}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
    >
      <figure onClick={(e) => e.stopPropagation()}>{children}</figure>
      {flippable && index > 0 && (
        <button className="nav prev" aria-label="Previous" onClick={(e) => (e.stopPropagation(), onStep(-1))}>
          ‹
        </button>
      )}
      {flippable && index < total - 1 && (
        <button className="nav next" aria-label="Next" onClick={(e) => (e.stopPropagation(), onStep(1))}>
          ›
        </button>
      )}
      <button className="close" aria-label="Close" onClick={onClose}>
        ×
      </button>
    </div>
  )
}