# Renshuchess

A free, focused chess opening trainer: build studies, learn lines move by move,
and let FSRS-6 schedule the next review.

Live at **https://renshuchess.davidmartins.net**

Source and issues: **https://github.com/DaveMcMartin/renshuchess**

Security reports: see [`SECURITY.md`](SECURITY.md).

## What it does

- **Studies → chapters → lines.** Each line is a sequence of moves with an optional note on every ply and a selected training side. New lines can be built on the board or imported from PGN, including `{comments}`.
- **Learn mode.** The opponent replies automatically; you play your moves and follow an animated arrow (knight moves use an L-shaped path). Notes appear as you go. Finishing a line starts its first quiz.
- **Quiz mode + FSRS-6.** After the first quiz, a line is scheduled by a modern spaced-repetition scheduler with Again / Hard / Good / Easy and interval previews. Every review is logged.
- **Home queue.** Due lines and never-learned lines, with one-click continuous training.
- **Board.** Click or tap to move, legal-move markers, last-move and check highlights, promotion picker, flip, notes per move, and move sounds from Lichess. cburnett pieces, self-hosted.
- **Stockfish.** Optional local analysis in the line editor: three best lines with clickable moves and an evaluation bar beside the board. Lazy-loaded (Stockfish 17.1 lite single-threaded, ~7 MB). Never loaded during a quiz.
- **Passwordless auth.** Email magic links and discoverable passkeys. Turnstile protects account creation. Strict CSP, hashed session tokens, one-time links, scoped rate limits.
- **Your data.** One-click ZIP export (CSV files plus one PGN per line in study/chapter folders) and permanent, self-service account deletion. Privacy policy: `/privacy.html`; terms: `/terms.html`.

## Stack

- Cloudflare Workers + static assets (plain HTML/CSS/ES modules; no frontend framework or build step)
- Cloudflare D1 (SQLite)
- Cloudflare Email Sending (`send_email` binding)
- Cloudflare Turnstile
- Libraries: `@simplewebauthn/server`, `@simplewebauthn/browser`, `chess.js`, `ts-fsrs`

Each screen is a normal HTML document in `public/` with its own small page script.
There is no client-side router or SPA shell; dynamic IDs are query parameters
(`study.html?id=...`, `train.html?id=...&mode=learn`). The API is a small
hand-rolled router in `src/`. No ORM, no framework.

## Account data

- **Export.** `GET /api/account/export` returns a ZIP with CSV files for the account,
  a passkey summary, studies, chapters, lines, and reviews, plus one PGN per line
  under `studies/<study>/<chapter>/`. Security-only records are excluded: session
  and magic-link token hashes, WebAuthn challenges, passkey credential IDs, public
  keys, counters, and transport hints. Short-lived rate-limit counters are also
  excluded; they expire within 24 hours.
- **Deletion.** `DELETE /api/account` removes the user and all associated rows from
  the live D1 database: sessions, magic links, passkeys, WebAuthn challenges, studies,
  chapters, lines, cards, reviews, and the email rate-limit counter. There is no
  soft-delete.
- **Policies.** The privacy policy is served at `/privacy.html` and the terms at
  `/terms.html`. Both are plain static pages in `public/`.

## Local development

Requires Node.js 24 or newer.

```sh
npm install
cp .dev.vars.example .dev.vars              # Turnstile test keys
npm run vendor                              # copies chess.js, WebAuthn browser bundle, Stockfish
npm run db:migrate:local
npm run dev
```

Open http://localhost:8787 (not `127.0.0.1` if you want to test passkeys — WebAuthn
requires a real domain name; `localhost` works, a bare IP does not).

`.dev.vars` uses Cloudflare's official always-pass Turnstile test keys, so signup
works locally without a challenge. Magic-link emails are not sent; Wrangler writes
the text and HTML to `.wrangler/tmp/email/` and logs the link.

Tests:

```sh
npm test
```

## Pull requests

Pull requests are covered by three workflows and a template:

- `CI` — unit/integration tests, JavaScript syntax, page bundling, and a Worker dry-run build.
- `Security` — Gitleaks secret scanning and `npm audit` on every PR, push to `main`, and weekly.
- `Dependency Review` — blocks high-severity vulnerable dependency changes.
- The PR template asks for vendor, license/credit, and account-data checks.

## Configuration

### Turnstile

Production widget site key is in `wrangler.jsonc` (`TURNSTILE_SITE_KEY`). The widget
only allows `renshuchess.davidmartins.net`; local development uses Cloudflare's
test keys instead.

Set the secret once:

```sh
npx wrangler secret put TURNSTILE_SECRET
```

If the site key is present but the secret is missing, auth requests fail closed.
Local development overrides both with the documented test keys in `.dev.vars`.

### Email sending

Email Sending is enabled for the `renshuchess.davidmartins.net` subdomain and its
SPF/DKIM/DMARC records are live. The Worker sends from `login@renshuchess.davidmartins.net`
via the native `EMAIL` binding in `wrangler.jsonc`.

> **Important:** on the Workers **Free** plan Cloudflare Email Sending only delivers
> to *verified destination addresses*. Public signups need the Workers Paid plan
> or a different transactional email provider. Watch `wrangler tail` for
> `[email] send failed` logs.

No API key or SMTP server is involved.

## Deploy

```sh
npx wrangler d1 migrations apply renshuchess --remote
npx wrangler deploy
npx wrangler secret put TURNSTILE_SECRET
```

The Worker is pinned to the custom domain `renshuchess.davidmartins.net` with
`workers_dev: false`.

If you want to deploy your own version, you may need to create your own cloudflare account and change wrangler.jsonc accordingly.

## Credits and attribution

Renshuchess would not exist without these projects:

- **Chess pieces** — [cburnett](https://github.com/lichess-org/lila/tree/master/public/piece/cburnett) by Colin M.L. Burnett, used under the BSD 3-Clause option. Full notice: `public/pieces/LICENSE.txt`.
- **Stockfish.js 17.1** (lite, single-threaded) — [nmrugg/stockfish.js](https://github.com/nmrugg/stockfish.js), built from [official Stockfish](https://github.com/official-stockfish/Stockfish). GPLv3; the engine is distributed as a separate worker asset. Full license: `public/stockfish/LICENSE.txt`; authors: `public/stockfish/AUTHORS.txt`.
- **chess.js** — Jeff Hlywa, BSD 2-Clause.
- **SimpleWebAuthn** (browser and server) — Matthew Miller, MIT. The server's bundled ASN.1/WebAuthn dependency stack (MIT, BSD-3-Clause, Apache-2.0, and 0BSD) is credited in full in the third-party notices.
- **ts-fsrs** — Open Spaced Repetition, MIT.
- **Move sounds** — the `sfx` set by [Enigmahack](https://github.com/Enigmahack), from [Lichess](https://github.com/lichess-org/lila/tree/master/public/sound/sfx), used under AGPLv3+. Files: `public/sounds/`.

Complete license texts for the dependencies are in
[`public/THIRD_PARTY_NOTICES.txt`](public/THIRD_PARTY_NOTICES.txt), served at
`/THIRD_PARTY_NOTICES.txt`.

## License

Renshuchess is licensed under the
[GNU Affero General Public License, version 3 only](LICENSE)
(`AGPL-3.0-only`). If you run a modified version as a network service, the AGPL
requires you to offer its corresponding source code to users.
