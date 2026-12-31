# Reel Factory

Automated Instagram Reels pipeline with a 4-desk workflow, Manager dashboard, SQLite storage, and local `ffmpeg` rendering.

## Requirements

- **Node.js `>= 22.5.0`** (uses built-in `node:sqlite`, `process.loadEnvFile`, `node:crypto`, and `node:test`)
- **`ffmpeg` + `ffprobe`** on `PATH` (optional for local demos; without it, Desk 3 generates SVG placeholder cards instead of MP4s)

## Quick Start

```bash
cp .env.example .env
# Optional: fill the dashboard with demo data (resets trends, ideas, reels, and logs)
npm run seed
# Start the dashboard and scheduler
npm start
```

Open `http://127.0.0.1:3000`.

### First-Start Demo Seeding

Demo data is **not** seeded automatically on restart. Run `npm run seed` manually, or set `SEED_DEMO=1` in `.env` (which only seeds when **all** of `trends`, `ideas`, `reels`, and `logs` are empty).

## Connect Instagram (No Facebook Page Required)

Desk 4 defaults to the **Instagram API with Instagram Login** (`https://graph.instagram.com`), so you do **not** need to link a Facebook Page.

1. Switch your Instagram account to **Business** or **Creator** in the Instagram app.
2. Go to [Meta for Developers](https://developers.facebook.com/), create an app, and add the **Instagram** product (**API setup with Instagram login**).
3. Under **Generate access tokens**, add your Instagram account and generate a token with:
   - `instagram_business_basic`
   - `instagram_business_content_publish`
   - `instagram_business_manage_insights` *(optional, for daily views/likes)*
4. Add to `.env`:

```env
IG_ACCESS_TOKEN=your-instagram-login-token
# Optional: defaults to "me" on graph.instagram.com, or paste your Instagram User ID
IG_USER_ID=
IG_API_URL=https://graph.instagram.com
IG_API_VERSION=v23.0
APP_BASE_URL=https://your-public-domain.example
```

*(If you ever want legacy Facebook Page login instead, set `IG_API_URL=https://graph.facebook.com` and set `IG_USER_ID` to your Instagram Business Account ID.)*

## Storage (Local or S3-Compatible Cloud)

- By default, rendered files are saved locally to `data/storage/` and served at `/media/<key>`.
- To upload directly to **Cloudflare R2, AWS S3, Backblaze B2, or MinIO**, fill in:

```env
STORAGE_KEY=your-access-key-id
STORAGE_SECRET=your-secret-access-key
STORAGE_BUCKET=your-bucket-name
STORAGE_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
STORAGE_REGION=auto
STORAGE_PUBLIC_URL=https://media.your-domain.example
```

When configured, uploads use built-in AWS Signature V4 (`node:crypto` + `fetch`, zero extra packages) and pass the public URL directly to Instagram.

## Security & Public Deployment (`APP_BASE_URL`)

By default, the server binds to `127.0.0.1`. Before exposing it publicly so Instagram can fetch `/media/*.mp4`:

- Serve behind HTTPS and set `APP_BASE_URL=https://your-domain.example` (not needed if `STORAGE_PUBLIC_URL` points to your public bucket).
- Set `HOST=0.0.0.0` (or keep `127.0.0.1` behind a reverse proxy).
- Set **`ADMIN_PASS`** (HTTP Basic auth, user defaults to `ADMIN_USER=admin`) and/or **`ADMIN_TOKEN`** (Bearer token).
  - Dashboard (`/`), static assets, and `/api/*` require auth when either is set.
  - `/media/*` stays public so Instagram can download rendered MP4s.
- Keep `AUTO_MODE_FORCE=0` and `AUTOMATION_MODE=manual` until you reach `CLEAN_DAYS_REQUIRED` clean consecutive runs.

## Testing

```bash
npm test
```

Runs the built-in Node test runner (`node --test`).
