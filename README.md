# imagehost

Image and video hosting on Netlify: a React SPA, Netlify Functions for the API,
Netlify Blobs for storage and Netlify Identity for accounts.

- **Signed-in users** upload images and videos to their own gallery, view them and delete them.
- **Anonymous visitors** can upload images, but cannot read or delete them afterwards. These uploads are rate-limited per IP.
- **Admins** (Identity role `admin`) see everyone's media, including who uploaded it, and can delete any of it.

Images can be up to 16 MB (JPEG, PNG, GIF, WebP, AVIF). Videos can be up to 200 MB (MP4, WebM, QuickTime).

## How uploads work

Function request bodies are capped at 6 MB, so the browser splits each file into 4 MiB
chunks. An upload goes through these steps:

1. `POST /api/uploads` creates a record (metadata only).
2. `PUT …/thumbnail` sends a thumbnail that the browser rendered itself (WebP, or JPEG where WebP is unavailable).
3. `PUT …/chunks/:index` sends the chunks, three at a time, with retries.
4. `POST …/complete` marks the upload ready.

Anonymous uploads follow the same steps under `/api/anonymous/uploads`, using a per-upload
token. A daily scheduled function (`cleanup`) deletes uploads that were abandoned and
data that no record points to.

## Layout

```
src/              React frontend
shared/media.ts   types and limits shared by browser and functions
netlify/functions one file per API route
netlify/lib       auth, storage, upload and streaming helpers
scripts/          end-to-end API checks (e2e.mjs, e2e-admin.mjs)
```

## Development

```sh
npm install
npm run dev        # netlify dev on http://localhost:8888
npm run typecheck
npm run build
```

Deploy with `netlify deploy --prod`. Identity has to be enabled on the site; to make
someone an admin, give them the role `admin` in the Netlify UI.
