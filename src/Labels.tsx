import { useEffect, useState, type FormEvent } from 'react'
import {
  MAX_LABEL_DESCRIPTION,
  MAX_LABEL_NAME,
  MAX_PUBLICATION_TITLE,
  PUBLICATION_KINDS,
  publicationPath,
  type AdminLabel,
  type Label,
  type Publication,
  type PublicationKind,
  type PublicationSummary,
} from '../shared/labels'
import { ownerLabel } from '../shared/media'
import { adminLabelApi, labelApi, useLabels } from './labelApi'

const KIND_NAMES: Record<PublicationKind, string> = { feed: 'RSS feed', album: 'Photo album' }

const absolute = (path: string) => new URL(path, location.origin).href

function CopyLink({ url }: { url: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <span className="copy-link">
      <input readOnly value={url} onFocus={(e) => e.target.select()} aria-label="Link" />
      <button
        type="button"
        className="secondary"
        onClick={async () => {
          await navigator.clipboard.writeText(url)
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </span>
  )
}

function PublicationEditor({
  label,
  kind,
  run,
}: {
  label: Label
  kind: PublicationKind
  run: ReturnType<typeof useLabels>['run']
}) {
  const publication: Publication | undefined = label[kind]
  const [title, setTitle] = useState(publication?.title ?? label.name)
  useEffect(() => setTitle(publication?.title ?? label.name), [publication?.title, label.name])

  if (!publication) {
    return (
      <div className="publication off">
        <h4>{KIND_NAMES[kind]}</h4>
        <span className="muted">Not published.</span>
        <button className="secondary" onClick={() => run(() => labelApi.publish(label.id, kind, { access: 'token' }))}>
          Publish with token
        </button>
        <button className="secondary" onClick={() => run(() => labelApi.publish(label.id, kind, { access: 'public' }))}>
          Publish publicly
        </button>
      </div>
    )
  }

  const url = absolute(publicationPath(kind, publication))
  const saveTitle = (e: FormEvent) => {
    e.preventDefault()
    if (title.trim() && title.trim() !== publication.title) run(() => labelApi.publish(label.id, kind, { title }))
  }
  return (
    <div className={`publication${publication.enabled ? '' : ' disabled'}`}>
      <h4>
        {KIND_NAMES[kind]}
        {!publication.enabled && <span className="tag">off</span>}
      </h4>
      <form className="row" onSubmit={saveTitle}>
        <label>
          Title
          <input value={title} maxLength={MAX_PUBLICATION_TITLE} onChange={(e) => setTitle(e.target.value)} onBlur={saveTitle} />
        </label>
      </form>
      <div className="row">
        <select
          value={publication.access}
          aria-label="Access"
          onChange={(e) => {
            const access = e.target.value as Publication['access']
            if (access === 'public' && !confirm(`Make the ${KIND_NAMES[kind].toLowerCase()} readable by anyone with its link?`)) return
            run(() => labelApi.publish(label.id, kind, { access }))
          }}
        >
          <option value="token">Needs access token</option>
          <option value="public">Public</option>
        </select>
        {publication.access === 'token' && (
          <button
            className="link"
            onClick={() => {
              if (confirm('Issue a new token? Every link handed out so far, including links to single files, stops working.')) {
                run(() => labelApi.rotateToken(label.id, kind))
              }
            }}
          >
            Rotate token
          </button>
        )}
        <button className="link" onClick={() => run(() => labelApi.publish(label.id, kind, { enabled: !publication.enabled }))}>
          {publication.enabled ? 'Switch off' : 'Switch on'}
        </button>
        <button
          className="link danger"
          onClick={() => {
            if (confirm(`Delete the ${KIND_NAMES[kind].toLowerCase()}? Its link stops working for good.`)) {
              run(async () => {
                await labelApi.unpublish(label.id, kind)
                return { ...label, [kind]: undefined }
              })
            }
          }}
        >
          Delete
        </button>
      </div>
      <CopyLink url={url} />
      {kind === 'album' && publication.enabled && (
        <a href={url} target="_blank" rel="noreferrer">
          Open album
        </a>
      )}
    </div>
  )
}

function LabelCard({ label, run }: { label: Label; run: ReturnType<typeof useLabels>['run'] }) {
  const [name, setName] = useState(label.name)
  const [description, setDescription] = useState(label.description ?? '')
  useEffect(() => setName(label.name), [label.name])
  useEffect(() => setDescription(label.description ?? ''), [label.description])

  const save = (e?: FormEvent) => {
    e?.preventDefault()
    const changes: { name?: string; description?: string } = {}
    // A label always has a name; clearing the field puts the old one back.
    if (!name.trim()) setName(label.name)
    else if (name.trim() !== label.name) changes.name = name
    if (description.trim() !== (label.description ?? '')) changes.description = description
    if (Object.keys(changes).length) run(() => labelApi.update(label.id, changes))
  }

  return (
    <li className="label-card">
      <form onSubmit={save} className="label-head">
        <input className="label-name" value={name} maxLength={MAX_LABEL_NAME} onChange={(e) => setName(e.target.value)} onBlur={() => save()} aria-label="Name" />
        <span className="muted">{label.items.length === 1 ? '1 item' : `${label.items.length} items`}</span>
        <button
          type="button"
          className="link danger"
          onClick={() => {
            const published = PUBLICATION_KINDS.filter((k) => label[k]).map((k) => KIND_NAMES[k].toLowerCase())
            const also = published.length ? ` Its ${published.join(' and ')} will stop working.` : ''
            if (confirm(`Delete the label “${label.name}”? The media itself is kept.${also}`)) {
              run(() => labelApi.remove(label.id), { removed: label.id })
            }
          }}
        >
          Delete label
        </button>
      </form>
      <textarea
        value={description}
        maxLength={MAX_LABEL_DESCRIPTION}
        placeholder="Description (optional, shown on the album and in the feed)"
        rows={2}
        onChange={(e) => setDescription(e.target.value)}
        onBlur={() => save()}
      />
      <div className="publications">
        {PUBLICATION_KINDS.map((kind) => (
          <PublicationEditor key={kind} label={label} kind={kind} run={run} />
        ))}
      </div>
    </li>
  )
}

/** The signed-in user's labels: rename, describe, delete, and publish as feed and album. */
export function Labels() {
  const { labels, error, run } = useLabels()
  const [newName, setNewName] = useState('')

  async function create(e: FormEvent) {
    e.preventDefault()
    if (newName.trim() && (await run(() => labelApi.create({ name: newName })))) setNewName('')
  }

  return (
    <section className="labels-page">
      <form className="toolbar" onSubmit={create}>
        <input value={newName} maxLength={MAX_LABEL_NAME} placeholder="New label" onChange={(e) => setNewName(e.target.value)} aria-label="New label" />
        <button type="submit" disabled={!newName.trim()}>
          Create
        </button>
      </form>
      <p className="muted">To label media, select it in My media and choose Label…, or open an item and choose Add label.</p>
      {error && <p className="error">{error}</p>}
      {labels === null && !error && <p className="muted">Loading…</p>}
      {labels?.length === 0 && <p className="empty muted">No labels yet.</p>}
      <ul className="label-list">
        {labels?.map((label) => (
          <LabelCard key={label.id} label={label} run={run} />
        ))}
      </ul>
    </section>
  )
}

function PublicationStatus({
  label,
  kind,
  publication,
  onChange,
}: {
  label: AdminLabel
  kind: PublicationKind
  publication?: PublicationSummary
  onChange: (change: () => Promise<unknown>) => void
}) {
  if (!publication) return <span className="muted">—</span>
  // Admins never get the token, so only public publications can be opened from here.
  const linkable = publication.access === 'public' && publication.enabled
  return (
    <span className="admin-publication">
      {linkable ? (
        <a href={publicationPath(kind, publication)} target="_blank" rel="noreferrer">
          {publication.title}
        </a>
      ) : (
        <span title={publication.access === 'token' ? 'Needs the owner’s access token' : undefined}>{publication.title}</span>
      )}
      <span className="muted">{publication.access === 'public' ? 'public' : 'token'}</span>
      {!publication.enabled && <span className="tag">off</span>}
      <button className="link" onClick={() => onChange(() => adminLabelApi.setEnabled(label, kind, !publication.enabled))}>
        {publication.enabled ? 'Switch off' : 'Switch on'}
      </button>
      <button
        className="link danger"
        onClick={() => confirm(`Delete this ${KIND_NAMES[kind].toLowerCase()} for good?`) && onChange(() => adminLabelApi.unpublish(label, kind))}
      >
        Delete
      </button>
    </span>
  )
}

/** Admins: everyone's labels, with their feeds and albums. Tokens are never shown. */
export function AdminLabels() {
  const [labels, setLabels] = useState<AdminLabel[] | null>(null)
  const [error, setError] = useState<string>()

  const load = () =>
    adminLabelApi
      .list()
      .then((list) => {
        setLabels(list)
        setError(undefined)
      })
      .catch((e: Error) => setError(e.message))

  useEffect(() => {
    load()
  }, [])

  const change = async (action: () => Promise<unknown>) => {
    try {
      await action()
    } catch (e) {
      setError((e as Error).message)
    }
    await load()
  }

  return (
    <section className="labels-page">
      {error && <p className="error">{error}</p>}
      {labels === null && !error && <p className="muted">Loading…</p>}
      {labels?.length === 0 && <p className="empty muted">Nobody has created a label yet.</p>}
      {!!labels?.length && (
        <table className="admin-labels">
          <thead>
            <tr>
              <th>Label</th>
              <th>Owner</th>
              <th>Items</th>
              <th>Feed</th>
              <th>Album</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {labels.map((label) => (
              <tr key={`${label.owner.id}/${label.id}`}>
                <td>{label.name}</td>
                <td>{ownerLabel(label.owner)}</td>
                <td>{label.itemCount}</td>
                {PUBLICATION_KINDS.map((kind) => (
                  <td key={kind}>
                    <PublicationStatus label={label} kind={kind} publication={label[kind]} onChange={change} />
                  </td>
                ))}
                <td>
                  <button
                    className="link danger"
                    onClick={() =>
                      confirm(`Delete ${ownerLabel(label.owner)}'s label “${label.name}”? Their media is kept.`) &&
                      change(() => adminLabelApi.remove(label))
                    }
                  >
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}
