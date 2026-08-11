# WhatsApp PRO Bot — always-on worker

This folder is the actual bot. It is **not** part of the Lovable web app; it runs
as its own always-on Node process (Railway) and the dashboard talks to it over HTTP.

Login is by **pairing code** — no QR scanning.

---

## 1. Push this folder to GitHub

Create a new GitHub repo and upload the contents of this `bot/` folder
(`index.js`, `package.json`, `.env.example`).

## 2. Deploy on Railway

1. Go to <https://railway.app> → **New Project** → **Deploy from GitHub repo**.
2. Pick the repo. Railway detects Node and runs `npm start`.
3. Open **Variables** and add:

   | Variable | Value |
   |---|---|
   | `ADMIN_TOKEN` | a long random string (`openssl rand -hex 24`) — keep it secret |
   | `SESSION_DIR` | `/data/auth` |
   | `CORS_ORIGIN` | your dashboard URL, e.g. `https://yourapp.lovable.app` |
   | `OPENAI_API_KEY` | *(optional)* only if you want AI chatbot replies |

4. Open **Settings → Volumes** → **Add Volume**, mount path `/data`.
   **This is the important step** — the volume is what keeps you logged in
   forever across restarts and redeploys.
5. **Settings → Networking → Generate Domain**. Copy the URL
   (`https://something.up.railway.app`).

## 3. Link your WhatsApp (no QR)

1. Open the dashboard, paste the Railway URL and your `ADMIN_TOKEN`, hit **Connect**.
2. Type your WhatsApp number in international format, digits only
   (e.g. `2348012345678` — no `+`, no spaces).
3. Press **Get pairing code**. An 8-character code appears.
4. On your phone: **WhatsApp → Settings → Linked devices → Link a device →
   Link with phone number instead** → type the code.
5. Status flips to **Connected**. Done — it stays linked until you unlink it.

## 4. Run it locally instead (optional)

```bash
cd bot
cp .env.example .env      # fill in ADMIN_TOKEN
npm install
node --env-file=.env index.js
```

---

## API reference

All `/api/*` routes require the header `x-admin-token: <ADMIN_TOKEN>`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | public health check |
| GET | `/api/status` | connection state, phone, features, settings |
| GET | `/api/logs` | last 120 log lines |
| POST | `/api/pair` | `{ phone }` → `{ pairingCode }` |
| POST | `/api/logout` | unlink and wipe the session |
| POST | `/api/features` | toggle features |
| POST | `/api/settings` | emoji, bio text, chatbot prompt |

## Reality check

Baileys is an **unofficial** WhatsApp client. Features like antidelete,
status auto-viewing and always-online are not sanctioned by WhatsApp and
carry a real risk of the number being banned. Use a spare SIM, keep the
auto-react/auto-reply features gentle, and never bulk-message.
