# imagehost

Image and video hosting on Netlify: a React SPA, Netlify Functions for the API,
Netlify Blobs for storage and Netlify Identity for accounts.

- **Signed-in users** upload images and videos to their own gallery, view them and delete them.
- **Anonymous visitors** can upload images, but cannot read or delete them afterwards. These uploads are rate-limited per IP.
- **Admins** (Identity role `admin`) see everyone's media, including who uploaded it, and can label or delete any of it.

Images can be up to 16 MB (JPEG, PNG, GIF, WebP, AVIF). Videos can be up to 1 GB (MP4, WebM, QuickTime).

Identity's access token is good for an hour, and a login expires while the page is open all the
same — a laptop that slept overnight, a phone unlocked again in the morning. A request the server
refuses for that reason is renewed and sent once more, so nothing is noticed; a login that cannot
be renewed takes the user back to the sign-in page, saying so, instead of leaving errors on a page
that still looks signed in. The login is renewed ahead of time too, when the page is opened or
comes back to the front.

## Labels, feeds and albums

Signed-in users can put labels on their media; an item can carry any number of labels.
Each label can be published as one RSS feed and one photo album, managed on the
Labels tab:

- A feed or album has its own title and a random URL (`/feeds/<id>`, `/albums/<id>`).
  Renaming the label changes neither.
- An album page is written out by the server rather than by the app, so it reads the same
  without JavaScript: an old browser, and the crawler or chat app behind a link preview,
  get the title, the description and every item in the page, with a picture for the
  preview, and a tile opens its file in a new window. With JavaScript the same page keeps
  its album and gains the lightbox; nothing is fetched or drawn twice.
- Access is either **public** (anyone with the URL) or **token** (the URL also needs
  `?token=…`). Rotating the token revokes every link handed out with the old one,
  including links to single files, which carry the token too.
- A feed or album can be switched off and on again under the same URL, or deleted;
  a deleted one never comes back under its old URL.
- Items are ordered by when they were labelled, newest first. Feeds list the newest
  100 items, with the file as enclosure, so labelling an old photo makes a new entry.
- Deleting media takes it out of every feed and album at once. Deleting a label keeps
  its media and takes its feed and album offline.
- Admins see everyone's labels on the All labels tab, with links to their feeds and
  albums (tokens included), and can switch off or delete any feed, album or label.
  They can't change a publication's title, access or token.
- On the All media tab admins step outside the permission model: they can put media of
  any uploader on any label, of any uploader, in one go, and filter by any label. The
  picker offers every label of every user and tells apart labels of the same name by
  their owner; labels are not created there, only picked. Such an item names its
  uploader, and its file is served and listed like the label owner's own, so the owner
  sees the media too. Anonymous uploads can't be labelled.

Labels live in the `labels` blob store (one JSON blob per label, keyed by owner),
and `label-publications` maps a feed or album id back to its label. An item on a label
names the media by uploader as well as id, so a label can hold media of more than one
uploader; the ones of its own owner name no uploader, and so stay as small as before.

## WhatsApp

The WhatsApp tab links the user's WhatsApp account as a linked device (like WhatsApp
Web, via [Baileys](https://github.com/WhiskeySockets/Baileys)) and shows the photos,
videos and audio of their chats, sent and received, plus their contacts' statuses
from the last 24 hours. Pairing is by QR code or by pairing code.

- **Sync runs.** Netlify has no long-running servers, so a background function
  (`whatsapp-run`, up to 15 minutes) holds the connection. One starts when the tab is
  opened and keeps going while it stays open, while history keeps arriving and while
  there is media to download. A daily scheduled function (`whatsapp-daily`) connects
  every linked account once, because WhatsApp removes linked devices that stay offline
  for about two weeks. Nothing is received between runs; WhatsApp delivers it at the next.
  A lease in the user's state makes sure only one run per user is connected.
- **History.** The full history is requested. Media no longer on WhatsApp's servers
  is asked from the phone again. The item shows as waiting for the phone, which is asked
  every hour for a week (an hourly function, `whatsapp-hourly`, connects the accounts with
  items waiting) and at once whenever it shows it's online. What the phone doesn't have,
  or doesn't answer for in a week, shows as unavailable with the reason and a "Try again"
  button. View-once media isn't available to linked devices and isn't kept.
  A message that came without its media key shows as unavailable too; "Try again" asks the
  phone to send the message itself again, and it waits for the answer in the same way. If the
  phone doesn't send it, the item is unavailable again at once.
- **Size limit.** Files are stored up to 200 MB. Larger MP4/QuickTime videos are cut
  at the last keyframe that fits, without re-encoding (`netlify/lib/whatsapp/mp4cut.ts`
  rewrites the sample tables and reads only the needed byte ranges from WhatsApp's CDN).
  Anything else over 200 MB is skipped.
- **Statuses** older than 24 hours are hidden but kept. The user's own statuses are left out.
- **Import.** WhatsApp images and videos can be copied into My media, one at a time
  from the viewer or many at once with Select, where they can be labelled and
  published. The copy is independent of WhatsApp. Labelling WhatsApp items from the
  tab copies them into My media first, since labels hold gallery media.
- **Posting.** Media goes back out to a chat. Select items on My media or All media — an
  admin posts media of any uploader — and press WhatsApp…, or open one item and press
  Send to WhatsApp…. The latter works on the WhatsApp tab too, for chats and statuses:
  the stored file is sent as it is, without a copy in My media, audio and voice notes
  included, and the caption it came with is filled in to be kept, changed or cleared
  (audio has none). The picker offers the user's chats, and a number typed in is posted
  to as it is. A message may be typed along with the media, up to 1024 characters; it
  goes as the caption of the first item that arrives, and may be left out. The browser
  only queues the post: the account's sync run, which is what holds the connection,
  sends it and writes what happened back, and the tab and the open item say what became
  of it. Photos over 16 MB and audio over 64 MB aren't posted, and a video over 64 MB is
  cut at the last keyframe that fits first, without re-encoding.
- **Unlink** logs the device out and deletes the session and all WhatsApp media;
  imported copies stay. If the device is removed on the phone instead, the media stays
  until the user deletes it or links again.
- **Privacy.** Everything is stored per user; admins see none of it. The session keys
  (which grant full access to the WhatsApp account) are encrypted with AES-256-GCM
  using `WHATSAPP_SESSION_KEY`, 64 hex digits, set as an environment variable on the
  site (`openssl rand -hex 32`). Changing it logs every account out.

Stores: `whatsapp-state` (link state per user), `whatsapp-auth` (encrypted session),
`whatsapp-index` (item index per user and month, chat list, names, imports and posts),
`whatsapp-messages` (what's needed to download each item) and `whatsapp-data` (files
and thumbnails, in the same 4 MiB chunks as uploads).

This uses an unofficial WhatsApp client. WhatsApp's terms don't allow that, and an
account could in principle be restricted for it.

## How uploads work

Function request bodies are capped at 6 MB, so the browser splits each file into 4 MiB
chunks. An upload goes through these steps:

1. `POST /api/uploads` creates a record (metadata only).
2. `PUT …/thumbnail` sends a thumbnail that the browser rendered itself (WebP, or JPEG where WebP is unavailable).
   A video that yields no frame within 20 seconds goes without.
3. `PUT …/chunks/:index` sends the chunks, three at a time, with retries.
4. `POST …/complete` marks the upload ready.

A signed-in upload is retried for as long as the page is open: it waits out a dropped
connection and renews a login that expires meanwhile. The browser remembers what it hasn't
finished, by the file's name, size and modification date, so choosing the same file again
after a reload asks `GET /api/uploads/:id` which chunks have arrived and sends the rest.
Unfinished uploads are kept for 7 days. Cancelling one deletes it.

Anonymous uploads follow the same steps under `/api/anonymous/uploads`, using a per-upload
token. A daily scheduled function (`cleanup`) deletes uploads that were abandoned and
data that no record points to, takes deleted media off labels and removes feed and
album ids whose label is gone.

## Layout

```
src/              React frontend
shared/           types and limits shared by browser and functions
netlify/functions one file per API route
netlify/lib       auth, storage, upload, label and streaming helpers
tests/            test suite (see Tests)
scripts/          a check of the deployed site, and one-off maintenance
```

## Development

```sh
npm install
npm run dev        # netlify dev on http://localhost:8888
npm run typecheck
npm run build
```

Deploy with `npm run deploy`, which runs the type check and the tests first and checks the
deployed site afterwards, without signing in. It needs `NETLIFY_AUTH_TOKEN`, or a
`netlify login`. Identity has to be enabled on the site; to make
someone an admin, give them the role `admin` in the Netlify UI. The WhatsApp tab needs
`WHATSAPP_SESSION_KEY` (see above); locally, put it in `.env`.

### Tests

```sh
npm test                # logic, API and WhatsApp sync, in a few seconds
npm run test:browser    # the app in Chromium, WebKit (Safari) and on a phone screen
npm run test:all        # both
npm run test:watch      # the same, again on every change
npm run test:coverage   # what these leave out; details in coverage/index.html
```

They need Node 24, `ffmpeg` and `openssl`, but no running server, no network and no
account. The browsers are installed once with `npx playwright install chromium webkit`.

- `tests/logic` calls functions directly.
- `tests/api` sends requests to the Netlify Functions, routed by their own `config`, with
  Netlify's local Blobs server as storage. `tests/support/site.ts` stands in for the site:
  who is signed in is an argument, and every test starts with an empty site.
- `tests/whatsapp` runs the sync against a stand-in for WhatsApp's servers and the phone
  (`tests/support/whatsapp.ts`). Only the connection is made up: media is encrypted,
  downloaded and asked for again with Baileys' own code. So is time, which goes by as fast
  as the run gets its work done. What WhatsApp changes on its side, they can't notice.
- `tests/browser` opens the built app in a real browser, against the same site served over
  HTTPS, with a stand-in for Identity. A test can make requests fail or wait
  (`site.trouble.on`), and look into storage. WhatsApp's sync run isn't part of it: tests
  set down what it would have. After a failure, `npx playwright show-trace` replays it.

A new function has to be entered in `tests/api/access.test.ts` with who may call it. A test
marked `it.fails` or `test.fail` describes a known bug: once the bug is fixed the test fails, and the mark
comes off.

GitHub Actions runs the type check, the tests and the build on every push.

The album page is answered by `netlify/functions/album-page.ts`, which writes the page out
with `netlify/lib/album-page.ts`. Since that function has to name the app it loads, the
bundle and the stylesheet keep the fixed names `album.js` and `album.css` (`vite.config.ts`,
revalidated rather than cached for a year by `netlify.toml`) instead of hashed ones; the
names are written to `netlify/lib/album-assets.ts` on every build, so the two cannot drift
apart.
