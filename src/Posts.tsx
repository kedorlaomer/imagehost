import { useEffect, useRef, useState } from 'react'
import type { OutboundMedia, SendRequest } from '../shared/whatsapp'
import { postMedia, postStatus } from './whatsappApi'

/** A post of media to a chat, on its way to or already at the chat. */
interface PostItem {
  key: string
  /** Who it goes to, as the picker named it. */
  to: string
  media: OutboundMedia[]
  /** Whether a message went along with the media, as its caption. */
  text?: boolean
  state: SendRequest['state']
  /** How much of it arrived, once the post is over. */
  sent?: number
  error?: string
}

/** How often a post is asked about while it is on its way. */
const POST_POLL_MS = 2000
/** A post that is still queued after this long is given up on in the browser; it stays queued. */
const POST_GIVE_UP_MS = 5 * 60 * 1000

/** What a post is up to, in words. */
function postLine(post: PostItem): string {
  const count = post.media.length
  const items = `${count} item${count === 1 ? '' : 's'}${post.text ? ' with a caption' : ''}`
  const to = `to ${post.to}`
  if (post.state === 'queued') return `Posting ${items} ${to} — waiting for your WhatsApp connection`
  if (post.state === 'sending') return `Posting ${items} ${to}…`
  if (post.state === 'sent') return `Posted ${items} ${to}`
  return `Posted ${post.sent ?? 0} of ${items} ${to}${post.error ? ` · ${post.error}` : ''}`
}

/** How many of a post's items arrived. */
const landedOf = (request: SendRequest) => request.results?.filter((r) => r.sent).length ?? 0

const has = (media: OutboundMedia[], { owner, id }: OutboundMedia) => media.some((m) => m.id === id && m.owner === owner)

/**
 * The posts made from one tab. A post goes out in the account's sync run, which holds the
 * WhatsApp connection and not this browser; it is asked about until it is over, then left
 * to be dismissed.
 */
export function usePosts() {
  const [posts, setPosts] = useState<PostItem[]>([])
  /** Why a post could not be queued, or followed, and what was in it. */
  const [error, setError] = useState<{ message: string; media: OutboundMedia[] }>()
  /** When each post was queued, to give up on one that never goes out. */
  const queuedAt = useRef(new Map<string, number>())
  const onTheWay = posts.filter((p) => p.state === 'queued' || p.state === 'sending').map((p) => p.key).join(',')
  useEffect(() => {
    if (!onTheWay) return
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return
      for (const key of onTheWay.split(',')) {
        // Long past the time a post should have gone out: nothing more is asked about it
        // here, and it stays queued, to go out with the next connection.
        if (Date.now() - (queuedAt.current.get(key) ?? Date.now()) > POST_GIVE_UP_MS) {
          queuedAt.current.delete(key)
          setPosts((list) =>
            list.map((p) => (p.key === key ? { ...p, state: 'failed', error: 'Your WhatsApp connection is not up' } : p)),
          )
          continue
        }
        postStatus(key)
          .then((request) => {
            queuedAt.current.delete(key)
            setPosts((list) =>
              list.map((p) =>
                p.key === key
                  ? { ...p, state: request.state, sent: landedOf(request), error: request.error }
                  : p,
              ),
            )
          })
          .catch((e) => {
            // The post is gone from the queue, so there is nothing left to ask about it.
            queuedAt.current.delete(key)
            setPosts((list) => list.filter((p) => p.key !== key))
            setError({ message: (e as Error).message, media: [] })
          })
      }
    }, POST_POLL_MS)
    return () => clearInterval(timer)
  }, [onTheWay])

  /** Queues a post, and starts watching it on its way. `name` is what the picker called the chat. */
  async function start(chat: string, name: string | undefined, media: OutboundMedia[], message: string) {
    setError(undefined)
    try {
      const request = await postMedia(chat, media, message || undefined)
      queuedAt.current.set(request.id, Date.now())
      setPosts((list) => [
        ...list,
        { key: request.id, to: name ?? `+${chat.split('@')[0]}`, media, text: !!message, state: request.state },
      ])
    } catch (e) {
      setError({ message: (e as Error).message, media })
    }
  }

  function dismiss(key: string) {
    queuedAt.current.delete(key)
    setPosts((list) => list.filter((p) => p.key !== key))
  }

  return { posts, error, clearError: () => setError(undefined), start, dismiss }
}

/** What became of the posts made from a tab, above its grid. */
export function PostList({ posts: { posts, error, dismiss } }: { posts: ReturnType<typeof usePosts> }) {
  return (
    <>
      {error && <p className="error">{error.message}</p>}
      {posts.length > 0 && (
        <ul className="posts">
          {posts.map((post) => (
            <li key={post.key} className={post.state === 'failed' ? 'failed' : undefined}>
              <span className="name">{postLine(post)}</span>
              {post.state === 'sent' || post.state === 'failed' ? (
                <button className="link" onClick={() => dismiss(post.key)}>
                  Dismiss
                </button>
              ) : undefined}
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

/** The same for the item open in the lightbox, which covers the list: its latest post only. */
export function PostNote({ posts: { posts, error }, media }: { posts: ReturnType<typeof usePosts>; media: OutboundMedia }) {
  if (error && has(error.media, media)) return <span className="post failed" role="status">{error.message}</span>
  const post = posts.findLast((p) => has(p.media, media))
  if (!post) return null
  return (
    <span className={`post${post.state === 'failed' ? ' failed' : ''}`} role="status">
      {postLine(post)}
    </span>
  )
}
