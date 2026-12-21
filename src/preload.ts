import { useEffect, useRef } from 'react'

/**
 * What the browser has to fetch for one neighbour of the item the lightbox shows.
 *
 * A `video` or an `audio` is played back by a media element, so it is asked for through one that
 * stays in the page; an `image` is asked for through a detached `Image`.
 */
export type PreloadTarget = { url: string; kind: 'image' | 'video' | 'audio' }

/**
 * How far off screen a neighbour is kept. One pixel wide is enough to stay in the document — and
 * so to keep loading — without taking up a visible part of the page.
 */
const HIDDEN = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none'

/**
 * Loads the media on either side of the item the lightbox shows, so that a swipe lands on
 * something that is already there: the full-resolution file for an image, and for a video enough
 * of it that a preview is ready rather than a wait for the file to arrive.
 *
 * `items` is the list being flipped through and `index` the open one. `target` says what to fetch
 * for an item, or null for one that has nothing to fetch — a WhatsApp item still downloading, say.
 * A neighbour is loaded once and left alone until it is no longer next to the open item.
 */
export function usePreloadNeighbours<T>(items: T[], index: number, target: (item: T) => PreloadTarget | null) {
  /** What the two neighbours are, worked out on every render and used by the effect below. */
  const wanted: PreloadTarget[] = []
  if (index >= 0) {
    for (const i of [index - 1, index + 1]) {
      const item = items[i]
      const neighbour = item && target(item)
      if (neighbour) wanted.push(neighbour)
    }
  }
  /** A change of list or of open item, which is all the effect has to notice. */
  const key = wanted.map(({ url, kind }) => `${kind} ${url}`).join(' | ')

  /** The neighbours asked for so far: the element they were asked for through, by url. */
  const kept = useRef(new Map<string, HTMLElement>())

  useEffect(() => {
    const players = kept.current
    // Only what is next to the open item is worth holding on to; the open one is on screen now.
    for (const [url, element] of players) {
      if (!wanted.some((n) => n.url === url)) {
        element.remove()
        players.delete(url)
      }
    }
    for (const { url, kind } of wanted) {
      if (players.has(url)) continue
      if (kind === 'image') {
        // Nowhere to put it: holding the reference is enough to keep the fetch going, and the
        // bytes are cached for the swipe.
        const image = new Image()
        image.decoding = 'async'
        image.src = url
        players.set(url, image)
        continue
      }
      // A player that is not in the document is torn down before it gets anywhere, so this one
      // stays in the page until the neighbour is no longer next to the open item.
      const player = document.createElement(kind === 'audio' ? 'audio' : 'video')
      player.preload = 'auto'
      player.muted = true
      player.setAttribute('aria-hidden', 'true')
      player.tabIndex = -1
      player.style.cssText = HIDDEN
      player.src = url
      player.load()
      document.body.append(player)
      players.set(url, player)
    }
  }, [key])

  // The lightbox went away: nothing is being flipped to any more.
  useEffect(
    () => () => {
      for (const player of kept.current.values()) player.remove()
      kept.current.clear()
    },
    [],
  )
}