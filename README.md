# PhoneBox

A small personal cloud for your photos and files. You open one web page on your phone, pick photos, and they leave the phone. The app is a single Cloudflare Worker with a small amount of storage glue, so it costs nothing on the free plan and needs no server of your own.

Built to be usable on an iPhone from Safari and installable to the Home Screen, with big buttons and no clutter.

## What it does

- Sign in with a short numeric code (each account has its own).
- Pick photos or files, watch the upload progress, see them listed with size and date.
- Download anything back; delete what you do not need.
- Shows how much space is used.
- Installs to the Home Screen as a standalone app (manifest, icons, no browser bars).
- Optionally stores files in a Telegram bot chat you own, which removes the storage limit entirely.

## Storage backends

**Cloudflare KV (default).** Files up to 25 MB each, 1 GB total, 1,000 writes per day on the free plan. No card needed. Simple and always available.

**Telegram bot (optional, recommended for volume).** Files are sent as documents into a private chat with a bot you create. Space becomes effectively unlimited and costs nothing. Uploads up to 50 MB per file through the Bot API; files up to 20 MB can be pulled back through the app, and anything larger is opened from the Telegram app itself, which has no such limit. If Telegram is not configured, or an upload to it fails, the app falls back to KV automatically.

To connect Telegram: message [@BotFather](https://t.me/BotFather), send `/newbot`, follow the prompts, copy the token it gives you. Open your new bot's chat and tap **Start** (a bot cannot message you until you do). Then paste the token into **Storage settings** in the app and press **Save token**.

## Deploy your own

You need a Cloudflare account (free, no card) and the Worker/KV API permissions.

```sh
export CLOUDFLARE_API_TOKEN=...     # token with Workers Scripts:Edit and Workers KV Storage:Edit
export CLOUDFLARE_ACCOUNT_ID=...
export SETUP_KEY=...                # optional one-time key, see below
sh deploy.sh
```

`deploy.sh` builds the bundle, creates the `phonebox` KV namespace if it is missing, uploads the Worker and turns on its `workers.dev` address. It prints the URL at the end.

Prefer the dashboard? Create a Worker, paste `worker.js` into the editor, create a KV namespace, and bind it to the Worker as `BUCKET`.

### First run

The first time you open the app it asks for a **setup key** and a new password. The setup key is whatever you set as `SETUP_KEY` on the Worker; if you left it unset, first-run setup is disabled and you must create the first account another way. Once an account exists, the setup screen refuses to run again.

After that, the app is a normal login: enter your code, and a session cookie keeps you in for 90 days.

### Accounts

Each account is a row in KV: name, salt, and a salted SHA-256 hash of its code. Accounts never see each other's files; every file key is namespaced by account id and every download and delete is checked against the caller's account. The owner account can add another account from **Storage settings** (name plus the code that account will use) and remove one along with its files.

## Security notes

- Codes are hashed with a random salt and 500 rounds of SHA-256. The plaintext is never stored.
- Sessions are HttpOnly, Secure, SameSite=Lax cookies; the token is 32 random bytes and lives in KV with an expiry.
- Ten wrong codes from one address locks login for an hour. Short numeric codes are only safe because of this, so do not raise it.
- There is no password reset flow on purpose: anyone who can reset would be able to take the account. If a code is lost, add a new account or clear `cfg/users` and set up again.
- The Worker never logs codes or tokens.

## Limits to know

- KV list results can lag a few seconds after an upload or delete; the app shows a just-uploaded file immediately so it never looks lost.
- A single KV value is capped at 25 MB, which is why the app refuses bigger files on that backend.
- Cloudflare's free plan gives 1 GB of KV storage and 1,000 writes per day.

## Files

| file | what it is |
| --- | --- |
| `worker.tpl.js` | the Worker source, with `__ICON192__` / `__ICON512__` / `__ICON180__` placeholders |
| `build.py` | draws the icons and writes `worker.js` (needs Pillow) |
| `deploy.sh` | builds and deploys with the Cloudflare API |
| `worker.js` | generated bundle, do not edit by hand |

## License

MIT.
