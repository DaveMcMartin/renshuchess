# Renshuchess

A free, open-source chess opening trainer: build studies from your own lines,
learn them move by move, and let FSRS-6 schedule the reviews.

Live at **https://renshuchess.davidmartins.net**.

![Renshuchess](public/og.png)

## Local development

You only need Rust stable. 

```sh
cargo run --bin renshuchess
```

Open http://localhost:8080. 

Magic links are printed in the server log in development. 

```sh
cargo test
```

## Deploy

Build the two binaries:

```sh
cargo build --release
```

It'll generate renshuchess and renshuchess-cron. Put the server behind a proxy and running the cron once a day is enough. 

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
