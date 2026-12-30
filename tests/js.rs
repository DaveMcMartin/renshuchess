use boa_engine::{Context, ast::scope::Scope, interner::Interner, parser::{Parser, Source}};

fn parse(source: &[u8]) -> Result<(), String> {
    let mut interner = Interner::new();
    Parser::new(Source::from_bytes(source))
        .parse_script(&Scope::new_global(), &mut interner)
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[test]
fn first_party_javascript_parses_without_node() {
    let mut paths = std::fs::read_dir("public/js")
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|extension| extension == "js"))
        .collect::<Vec<_>>();
    paths.sort();
    assert!(!paths.is_empty());
    for path in paths {
        let source = std::fs::read(&path).unwrap();
        if let Err(error) = parse(&source) {
            panic!("{}: {error}", path.display());
        }
    }
}

#[test]
fn javascript_check_rejects_invalid_syntax() {
    assert!(parse(b"const = ;").is_err());
}

#[test]
fn move_sounds_select_capture_check_and_volume() {
    let mut context = Context::default();
    context
        .eval(Source::from_bytes(
            r#"
            globalThis.window = globalThis;
            globalThis.played = [];
            globalThis.Audio = class {
              constructor(src) { this.src = src; }
              cloneNode() {
                const src = this.src;
                return { volume: 1, play() { played.push(`${src}@${this.volume}`); return Promise.resolve(); } };
              }
            };
            "#,
        ))
        .unwrap();
    let sound = std::fs::read("public/js/sound.js").unwrap();
    context.eval(Source::from_bytes(sound.as_slice())).unwrap();
    context
        .eval(Source::from_bytes(
            "RcSound.playMoveSound('Nf3'); RcSound.playMoveSound('Nxe5'); RcSound.playMoveSound('Qh5+'); RcSound.playMoveSound('O-O'); RcSound.playMoveSound('e8=Q');",
        ))
        .unwrap();
    let played = context.eval(Source::from_bytes("played.join(',')")).unwrap();
    assert_eq!(
        played.as_string().unwrap().to_std_string_lossy(),
        "/sounds/move.mp3@0.65,/sounds/capture.mp3@0.65,/sounds/check.mp3@0.65,/sounds/move.mp3@0.65,/sounds/move.mp3@0.65"
    );
}
