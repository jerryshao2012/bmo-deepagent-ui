# Deploying `bmo-deepagent-ui` to Vercel

Vercel runs Next.js in serverless mode without the custom Node server (`server.cjs`), so WebSockets (`/api/ws`) and local disk storage (`data/markdown_threads/`) are not available. Instead, collaborative Markdown Preview sync uses **Redis** for text/metadata and **private Vercel Blob** for images and file attachments.

## Architecture on Vercel

| Capability | Implementation | Storage / Transport |
|---|---|---|
| Markdown text sync | `/api/ws-fallback` (`GET ?poll=1`, `POST`) | **Redis for Vercel** (`markdown_thread:<id>`, 30-day TTL) |
| Real-time updates | Automatic 1s HTTP polling when hostname contains `vercel` (or `?poll_only=1`) | Short-lived `fetch` (`cache: "no-store"`), avoids serverless SSE timeouts |
| File uploads ≤ 4 MB | `POST /api/markdown-images/[markdownId]` (`FormData`) | **Private Vercel Blob** (`markdown-assets/<id>/<uuid>-<name>`) + Redis metadata |
| File uploads > 4 MB (up to 10 MB) | Client direct upload via `/api/markdown-images/[markdownId]/blob-upload` + JSON registration | Bypasses Vercel's 4.5 MB serverless request body limit |
| File view / download | `GET /api/markdown-images/[markdownId]/[assetId](/download)` | Streams from private Vercel Blob via `@vercel/blob` `get()` |
| Automatic file cleanup | `DELETE /api/markdown-images/[markdownId]` + unreferenced-blob pruning in `/api/ws-fallback` | Deletes blobs on **Remove** or when links are deleted from Markdown (5s upload grace window) |

## Required Vercel Resources (Free Tier)

1. **Vercel Project** linked to this Git repository with Production branch set to `release-2026` (auto-deploys on push).
2. **Redis for Vercel** (Vercel Marketplace → Redis Cloud)
   - Free tier: 30 MB storage, 30 concurrent connections, **no monthly command cap** (ideal for 1s polling).
   - Auto-injects `REDIS_URL`.
3. **Vercel Blob** (Vercel Storage → Blob)
   - Free tier: 1 GB storage.
   - Access mode: **Private** (required by `put`/`get`/`upload` calls in this repo).
   - Auto-injects `BLOB_READ_WRITE_TOKEN` (plus `BLOB_STORE_ID`, `BLOB_WEBHOOK_PUBLIC_KEY`).

## Environment Variables

Configure these in **Vercel Dashboard → Project → Settings → Environment Variables**:

| Variable | Environments | Source | Purpose |
|---|---|---|---|
| `REDIS_URL` | Production, Preview, Development | Redis for Vercel | Markdown text sync and asset metadata |
| `BLOB_READ_WRITE_TOKEN` | Production, Preview, Development | Vercel Blob (Private) | Upload, stream, list, and delete attachments |
| `NEXT_PUBLIC_MARKDOWN_EXTENDED_ATTACHMENTS_ENABLED` | Production, Preview | Manual (`true`) | Enables PDF, Office (`.pptx`, `.docx`, `.xlsx`), and archive attachments |
| `NEXT_PUBLIC_LANGGRAPH_URL` | Production, Preview | Manual (optional) | Backend LangGraph URL (only needed if `/chat` backend is active) |
| `NEXT_PUBLIC_ASSISTANT_ID` | Production, Preview | Manual (optional) | Default assistant ID for `/chat` |
| `BACKEND_API_URL` | Production, Preview | Manual (optional) | Backend API URL for `/chat` and passkeys |
| `UPLOAD_API_KEY` | Production, Preview | Manual (optional) | Backend API key when proxying to backend |

> Never commit `.env.development.local` or real tokens to Git. `.env.development.local` is listed in `.gitignore`.

## Step-by-Step Setup

### 1. Provision Redis for Vercel
1. Open **Vercel Dashboard** → project `bmo-deepagent-ui` → **Storage**.
2. Click **Create Database** → select **Redis** (Redis for Vercel) → **Continue**.
3. Choose the free tier, create the database, and connect it to `bmo-deepagent-ui` for **Production**, **Preview**, and **Development**.

### 2. Provision Private Vercel Blob
1. In **Vercel Dashboard** → project `bmo-deepagent-ui` → **Storage**.
2. Click **Create Database** → select **Blob** → **Continue**.
3. Name the store (e.g., `bmo-markdown-assets`), select **Private** access, and create it.
4. Connect it to `bmo-deepagent-ui` for **Production**, **Preview**, and **Development**.

### 3. Install Dependencies (Yarn Only)
This repo uses **Yarn 4** (`yarn@4.18.0`). Always use `yarn`, never `npm install`:
```bash
yarn install
```
Required packages already in `package.json`: `redis`, `@vercel/blob`.

### 4. Test Locally in Vercel Serverless Mode (Before Deploying)
1. Pull environment variables locally:
   ```bash
   npx --yes vercel env pull --environment=development --yes .env.development.local
   ```
   Confirm `.env.development.local` contains valid `REDIS_URL` and `BLOB_READ_WRITE_TOKEN` values (if `REDIS_URL` is only in Production, copy it into `.env.development.local`).
2. Start Next.js **without** `server.cjs` to simulate Vercel:
   ```bash
   npx next dev -p 3001
   ```
3. Open two browser windows (e.g., normal + Incognito) at:
   ```text
   http://localhost:3001/?thread_id=707512&poll_only=1
   ```
4. Open **Markdown Preview** in both windows and verify:
   - Typing in one window syncs to the other within ~1 second.
   - Uploading small files (≤ 4 MB) and large files (4–10 MB, e.g., `.pdf`, `.pptx`, `.png`) succeeds and downloads cleanly.
   - Deleting a file link in Markdown or clicking **Remove** deletes the file from Vercel Blob.
5. Run local checks:
   ```bash
   yarn test:architecture
   yarn test:markdown-images
   yarn lint
   yarn build
   ```

### 5. Deploy to Vercel
Push to the `release-2026` branch to trigger Vercel auto-deploy (and keep `main` in sync for GitHub Actions CI):
```bash
git push origin main
git push origin HEAD:release-2026
```

## Troubleshooting

- **WebSocket `404` on `/api/ws`**: Normal on non-Vercel serverless hosts. On `*.vercel.app` hostnames, WebSockets are skipped automatically and 1s HTTP polling starts immediately.
- **`502` on file upload**: Verify `REDIS_URL` and `BLOB_READ_WRITE_TOKEN` are set in the active environment. Without `REDIS_URL`, `/api/markdown-images` falls back to proxying `BACKEND_API_URL`.
- **Office files (`.pptx`, `.docx`, `.xlsx`) rejected on upload**: Handled automatically — `/api/markdown-images` normalizes Office MIME types to `application/octet-stream` to match `isMarkdownAttachmentAsset`.
- **`413 Payload Too Large` on files > 4.5 MB**: Handled automatically — `uploadMarkdownAssets` switches to `@vercel/blob/client` direct browser-to-Blob upload for files > 4 MB.
