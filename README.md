# Renshuchess

A free, open-source chess opening trainer: build studies from your own lines,
learn them move by move, and let FSRS-6 schedule the reviews.

Live at **https://renshuchess.davidmartins.net**.

![Renshuchess](public/og.png)

## Stack

Cloudflare Workers and D1, plain HTML/CSS/ES modules. No frontend framework, no
client-side router, no build step. Auth uses SimpleWebAuthn; `chess.js` handles
the rules and `ts-fsrs` the scheduler. Stockfish runs locally in the line editor
only.

## Local development

Requires Node.js 24 or newer.

```sh
npm install
cp .dev.vars.example .dev.vars   # Turnstile test keys
npm run vendor                   # chess.js, WebAuthn browser bundle, Stockfish
npm run db:migrate:local
npm run dev
```

Open http://localhost:8787. Run the tests with `npm test`.

## Deploy

```sh
npx wrangler d1 migrations apply renshuchess --remote
npx wrangler deploy
```

Set `TURNSTILE_SECRET` with `npx wrangler secret put TURNSTILE_SECRET` if it is
not already configured. The Worker is pinned to `renshuchess.davidmartins.net`
(`workers_dev: false`) and sends mail through the native `EMAIL` binding. To
self-host, change the domain and D1 IDs in `wrangler.jsonc`.

## Credits

- **Chess pieces** — [cburnett](https://github.com/lichess-org/lila/tree/master/public/piece/cburnett) by Colin M.L. Burnett, BSD 3-Clause.
- **Stockfish.js 17.1** (lite, single-threaded) — [nmrugg/stockfish.js](https://github.com/nmrugg/stockfish.js), built from [official Stockfish](https://github.com/official-stockfish/Stockfish). GPLv3.
- **chess.js** — Jeff Hlywa, BSD 2-Clause.
- **SimpleWebAuthn** (browser and server) — Matthew Miller, MIT, including its bundled ASN.1/WebAuthn dependencies.
- **ts-fsrs** — Open Spaced Repetition, MIT.
- **Move sounds** — the `sfx` set by [Enigmahack](https://github.com/Enigmahack), from [Lichess](https://github.com/lichess-org/lila/tree/master/public/sound/sfx), AGPLv3+.

Complete license texts are in
[`public/THIRD_PARTY_NOTICES.txt`](public/THIRD_PARTY_NOTICES.txt), served at
`/THIRD_PARTY_NOTICES.txt`. Security reports: see [`SECURITY.md`](SECURITY.md).

## Sponsorship

Renshuchess is free to use and free to self-host. [GitHub Sponsors](https://github.com/sponsors/DaveMcMartin) pays for development time and the infrastructure that runs [renshuchess.davidmartins.net](https://renshuchess.davidmartins.net).

## License

Renshuchess is licensed under the
[GNU Affero General Public License, version 3 only](LICENSE)
(`AGPL-3.0-only`). If you run a modified version as a network service, the AGPL
requires you to offer its corresponding source code to users.
