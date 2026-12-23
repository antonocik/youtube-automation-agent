# AGENTS.md

Local installation notes for this checkout of `darkzOGx/youtube-automation-agent`.

## Run

```bash
npm ci                       # 386 packages; sharp + sqlite3 + ffmpeg-static are prebuilt
node index.js                # dashboard + HTTP API + scheduler
```

- `.env` is copied from `.env.example` with `PORT=12000`, `HOST=0.0.0.0`, and a generated `API_KEY`.
- Server log: `logs/server.log`. Health: `GET /health`.
- Mutating routes require `x-api-key: <API_KEY>`; the dashboard asks for it once in the browser.
- Sample/local storyboard render without any provider key:
  `npm run sample` or `POST /api/storyboard` with `{"text":"Title\nline\n\nTitle 2\nline"}`.
- `data/youtube_automation.db` holds the default workspace; `data/videos/` holds rendered MP4s.

## Local AI stack (configured)

- **Text**: Ollama 0.40.25 at `/usr/local/bin/ollama`, server on `127.0.0.1:11434`,
  models in `/workspace/ollama-models`, active model `qwen2.5:7b` (~7 tok/s on CPU; `qwen2.5:3b` kept as faster fallback).
  `.env`: `OLLAMA_BASE_URL=http://127.0.0.1:11434/v1`, `OLLAMA_MODEL=qwen2.5:7b`.
- **Narration**: `edge-tts` CLI (pip, symlinked to `/usr/local/bin/edge-tts`), online synthesis.
  `.env`: `TTS_PROVIDER=edge_tts`, `EDGE_TTS_VOICE=id-ID-ArdiNeural` (also `id-ID-GadisNeural`).
- **Visuals**: slideshow/ken-burns only; no image or stock provider key, so no Pexels B-roll.
- **Start everything**: `./start-local.sh`. Ollama binary lives outside the repo, so if this
  container is rebuilt, reinstall it:
  `curl -L -o /tmp/o.tar.zst https://github.com/ollama/ollama/releases/latest/download/ollama-linux-amd64.tar.zst && sudo tar --zstd -xf /tmp/o.tar.zst -C /usr/local && ollama pull qwen2.5:3b`.
- **Model quality**: a 3B model invents facts. Review every script; switch with
  `OLLAMA_MODEL=qwen2.5:7b` (slower, better) or go back to `OLLAMA_MODEL=qwen2.5:3b` for speed.

## Using a hosted OpenAI-compatible model instead of Ollama

Set all three and the app talks to any OpenAI-compatible endpoint:

```bash
LOCAL_LLM_BASE_URL=https://host/v1
LOCAL_LLM_API_KEY=...
LOCAL_LLM_MODEL=model-name
```

`utils/ai-text-service.js` iterates providers in object order and `ollama` comes before
`local_llm`, so remove/comment `OLLAMA_BASE_URL` (and `OLLAMA_MODEL`) or Ollama wins.

Gemini is checked after that loop, so `GEMINI_API_KEY` also loses to `OLLAMA_MODEL`. Working
Gemini setup: `GEMINI_API_KEY=...`, `GEMINI_MODEL=gemini-2.5-flash`, `OLLAMA_*` commented out.
Gemini image/TTS models are not on the free tier: `GEMINI_IMAGE_MODEL=off` keeps a free key
from spending ~90 s per production on quota-denied image calls (`off|none|false|disabled`).

Note: an OpenHands Cloud API key (`sk-oh-...`) authenticates `app.all-hands.dev/api/...`
but is rejected by `llm-proxy.app.all-hands.dev` (`token_not_found_in_db`); the proxy needs a
dedicated LLM key.

## Verify a real production

```bash
KEY=$(grep '^API_KEY=' .env | cut -d= -f2)
curl -s -X POST localhost:12000/generate -H 'Content-Type: application/json' \
  -H "x-api-key: $KEY" -d '{"topic":"...","style":"educational","length":"short"}'
# poll: curl -s localhost:12000/api/jobs/<jobId> -H "x-api-key: $KEY"
```

Outputs land in `data/videos/`, `data/audio/`, `data/captions/`. A short 5-scene video takes
about 3 minutes end to end on CPU.

## YouTube OAuth from the dashboard

Channel setup → **YouTube connection** runs the real OAuth flow; no CLI prompts.

| Route | Purpose |
|---|---|
| `GET /api/youtube/oauth/status` | Client/connection state, connected channel, `suggestedRedirectUri` |
| `POST /api/youtube/oauth/client` | Save client ID, secret, redirect URI (`config/credentials.json`, 0600) |
| `POST /api/youtube/oauth/start` | Google consent URL with a single-use `state` (10 min TTL) |
| `GET /api/youtube/oauth/callback` | Public but state-guarded; exchanges the code, then closes the popup |
| `POST /api/youtube/oauth/exchange` | Manual code fallback when the redirect URI cannot be registered |
| `POST /api/youtube/oauth/disconnect` | Clear stored tokens |

The redirect URI registered in Google Cloud must equal `<origin>/api/youtube/oauth/callback`
exactly; `suggestYouTubeRedirectUri()` derives it from `x-forwarded-proto`/`x-forwarded-host`,
so the proxied host yields the public URL. OAuth state lives in memory, so restarting the
server invalidates pending links. Tests: `tests/youtube-oauth.test.js`.

## UI

`/` serves `dashboard/studio.html`: the Indonesian seven-tab studio, wired to the live API
(dashboard stats, job queue, MP4 previews, readiness, TTS settings, YouTube OAuth, chat).
`/classic` serves the older English dashboard (`dashboard/index.html` + `app.js`), which still
backs its own Playwright suite. `express.static` runs with `index: false` so `/` resolves to
the studio route instead of the static `index.html`.

Studio-only endpoints:

| Route | Purpose |
|---|---|
| `POST /api/metadata/validate` | Runs `validateYouTubeMetadata` on a title/description/tags draft |
| `POST /api/agent/command` | Chat control surface: the model picks one action (`generate`, `readiness`, `status`, `schedule`, `youtube_status`, `answer`) and the server executes it through an existing path; a keyword planner takes over when the model fails |

The chat never invents outcomes: every reply is built from the rows the action actually changed
or read, and the studio's terminal streams real job stage/progress from `GET /api/jobs/:id`.

## Auth0 SSO for the studio

SSO is optional and off unless `AUTH0_DOMAIN` and `AUTH0_CLIENT_ID` are set. When it is on, `/`
shows a login gate and no dashboard data loads until the browser holds a verified Auth0 session.

Setup, in the Auth0 dashboard:

1. Applications → Create Application → **Single Page Application** (no client secret needed).
2. Allowed Callback URLs and Allowed Logout URLs: `<dashboard origin>/` — must match
   `AUTH0_REDIRECT_URI` exactly, including the trailing slash.
3. Copy the domain and client ID into `.env` and add at least one allowlist entry:

```bash
AUTH0_DOMAIN=your-tenant.eu.auth0.com
AUTH0_CLIENT_ID=your-spa-client-id
AUTH0_REDIRECT_URI=https://your-dashboard-host/
AUTH0_ALLOWED_EMAILS=you@example.com
# or AUTH0_ALLOWED_DOMAINS=example.com
```

How it works: the page redirects to Auth0 with PKCE (`code_challenge_method=S256`), the server
exchanges the code at `POST /api/auth/token` and validates the returned `id_token` against the
tenant JWKS (RS256, `iss`, `aud`, `exp`), then the browser sends that token as
`Authorization: Bearer` on every API call. `x-api-key` keeps working, so local access and CI do
not depend on Auth0.

| Route | Purpose |
|---|---|
| `GET /api/auth/config` | Public: `enabled`, `domain`, `clientId`, `scope`, `redirectUri`, `allowlistConfigured` |
| `POST /api/auth/token` | Exchanges an Auth0 PKCE code, validates the id_token, returns it plus the principal (10 attempts/min per client) |
| `GET /api/auth/me` | Protected: who the current credential belongs to (`via: api-key` or `auth0`) |

Guardrails worth remembering: an empty allowlist refuses every login (the gate says so), the
allowlist contents never leave the server, `redirect_uri` must equal the configured value, and
the HTML shell itself is public while every mutating/authenticated route is not.

## Tests

`npm test` (core + creator + OAuth + agent command), `npm run test:dashboard` (classic + studio UI),
`npm run lint`. The dashboard suite needs a browser once: `npx playwright install chromium`.
