# Renshuchess

A free, open-source chess opening trainer: build studies from your own lines,
learn them move by move, and let FSRS-6 schedule the reviews.

Live at **https://renshuchess.davidmartins.net**.

![Renshuchess](public/og.png)

## Stack

A Rust server (Axum, Askama, sqlx, SQLite) and plain HTML/CSS. The board,
editor, and trainer are server-rendered; a small script adds click/drag board
interaction, smooth in-place page updates with move animations, and editor
analysis running Stockfish Lite (WebAssembly) in the browser. Sign-in email
goes through Mailgun SMTP. There is no captcha and no backup job.

## Local development

Rust stable. No Node.js. JavaScript syntax and sound tests run in Rust through
Boa, which is a dev-only dependency and is not included in the server binary.

```sh
cargo run --bin renshuchess
```

Open http://localhost:8080. Development means no `APP_ORIGIN` or a localhost
origin: a relative `DATABASE_PATH` is allowed and, with no SMTP settings, magic
links are printed in the server log. Nonlocal requests are rejected until
`APP_ORIGIN` is configured. Copy `.env.example` when you want Mailgun.

```sh
cargo test
```

## Deploy

```sh
cargo build --release
```

That produces `renshuchess` and `renshuchess-cron`. Run them as a dedicated
user behind Caddy. Put each release in its own directory and point a `current`
symlink at it. An update is: upload the two binaries, switch the symlink,
restart the service. The server applies SQLite migrations before it listens.
The cron binary only deletes expired rows. It never migrates and never backs
up the database.

```
# /etc/systemd/system/renshuchess.service
[Service]
User=renshuchess
EnvironmentFile=/etc/renshuchess.env
ExecStart=/opt/renshuchess/current/renshuchess
Restart=on-failure

# crontab
15 3 * * * set -a; . /etc/renshuchess.env; set +a; /opt/renshuchess/current/renshuchess-cron

# Caddy
renshuchess.davidmartins.net {
  reverse_proxy 127.0.0.1:8080
}
```

Set `APP_ORIGIN` to the public https origin, `DATABASE_PATH` to an absolute
persistent path such as `/var/lib/renshuchess/renshuchess.sqlite`, and configure
`SMTP_HOST`, `SMTP_USERNAME`, and `SMTP_PASSWORD`. Create the database directory
and make it writable by the service user before starting. Public origins refuse
to start without these settings; local development does not require them. The
app trusts `X-Forwarded-For` from that local proxy. Do not expose the listen
port directly. Stockfish Lite is bundled under `public/stockfish/`, so the
server needs no extra engine binary.

### Moving an existing D1 database

Export the D1 database to a SQLite file and point `DATABASE_PATH` at it. On
startup the server adopts the existing schema and only applies newer
migrations. Existing COSE passkeys are read when their algorithm is supported
by `webauthn-rs` 0.6.3. EdDSA and other unsupported legacy credentials will
need re-registration after a magic-link sign-in; test your authenticators
before cutover. There is no backup to restore from, so take your own copy before
the cutover if you want one.

## Credits

- **Chess pieces** — [cburnett](https://github.com/lichess-org/lila/tree/master/public/piece/cburnett) by Colin M.L. Burnett, BSD 3-Clause.
- **shakmaty / pgn-reader** — Niklas Fiekas, GPL-3.0-or-later.
- **webauthn-rs** — Kanidm, MPL-2.0.
- **FSRS-6** — the long-term scheduler ported from ts-fsrs, MIT.
- **Stockfish Lite** — [Stockfish.js 17.1 Lite Single](https://github.com/nmrugg/stockfish.js), built from [official Stockfish](https://github.com/official-stockfish/Stockfish), GPLv3, bundled under `public/stockfish/`.
- **Move sounds** — the `sfx` set by [Enigmahack](https://github.com/Enigmahack), from [Lichess](https://github.com/lichess-org/lila/tree/master/public/sound/sfx), AGPLv3+.

License texts for Rust crates and browser assets are generated in
[`public/THIRD_PARTY_NOTICES.txt`](public/THIRD_PARTY_NOTICES.txt). After changing
dependencies or asset notices, run `scripts/check-notices --write`; CI runs
`scripts/check-notices` to reject stale notices. Security reports: see
[`SECURITY.md`](SECURITY.md).

## License

Renshuchess is licensed under the
[GNU Affero General Public License, version 3 only](LICENSE)
(`AGPL-3.0-only`). If you run a modified version as a network service, the AGPL
requires you to offer its corresponding source code to users.
