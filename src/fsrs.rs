//! FSRS-6 long-term scheduler, matching ts-fsrs 5.4.2 with
//! `enable_short_term: false` and `enable_fuzz: false`.

use serde::Serialize;

const W: [f64; 21] = [
    0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835,
    0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
];
const REQUEST_RETENTION: f64 = 0.9;
const MAXIMUM_INTERVAL: i64 = 36500;
const S_MIN: f64 = 0.001;
const S_MAX: f64 = 36500.0;
const DAY_MS: i64 = 86_400_000;

#[derive(Clone, Copy, Debug)]
pub struct Card {
    pub state: i64,
    pub stability: f64,
    pub difficulty: f64,
    pub due_at: i64,
    pub last_review_at: i64,
    pub reps: i64,
    pub lapses: i64,
    pub learning_steps: i64,
    pub scheduled_days: i64,
    pub last_rating: i64,
}

#[derive(Clone, Copy, Debug)]
pub struct ReviewLog {
    pub rating: i64,
    pub state: i64,
    pub elapsed_days: i64,
    pub scheduled_days: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct Preview {
    pub label: String,
    #[serde(rename = "dueAt")]
    pub due_at: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct Previews {
    pub again: Preview,
    pub hard: Preview,
    pub good: Preview,
    pub easy: Preview,
}

pub fn rating_value(key: &str) -> Option<i64> {
    match key {
        "again" => Some(1),
        "hard" => Some(2),
        "good" => Some(3),
        "easy" => Some(4),
        _ => None,
    }
}

pub fn rate(card: Option<Card>, rating: i64, now: i64) -> Result<(Card, ReviewLog), String> {
    if !(1..=4).contains(&rating) {
        return Err("Unknown rating".into());
    }
    Ok(schedule(card, rating, now))
}

pub fn previews(card: Option<Card>, now: i64) -> Previews {
    let preview = |rating| {
        let (next, _) = schedule(card, rating, now);
        Preview {
            label: interval_label(next.due_at - now),
            due_at: next.due_at,
        }
    };
    Previews {
        again: preview(1),
        hard: preview(2),
        good: preview(3),
        easy: preview(4),
    }
}

pub fn interval_label(ms: i64) -> String {
    let minutes = (ms as f64 / 60_000.0).round() as i64;
    if minutes < 60 {
        return format!("{}m", minutes.max(1));
    }
    let hours = (minutes as f64 / 60.0).round() as i64;
    if hours < 24 {
        return format!("{hours}h");
    }
    let days = (hours as f64 / 24.0).round() as i64;
    if days < 31 {
        return format!("{days}d");
    }
    let months = (days as f64 / 30.4).round() as i64;
    if months < 12 {
        return format!("{months}mo");
    }
    format!("{}y", ((days as f64 / 36.5).round() / 10.0))
}

pub fn fmt_due(timestamp: Option<i64>, now: i64) -> String {
    let Some(timestamp) = timestamp else {
        return "Not scheduled".into();
    };
    let diff = timestamp - now;
    if diff <= 0 {
        return if -diff < 60_000 {
            "Due now".into()
        } else {
            format!("{} overdue", relative(-diff))
        };
    }
    format!("in {}", relative(diff))
}

fn relative(ms: i64) -> String {
    let minutes = (ms as f64 / 60_000.0).round() as i64;
    if minutes < 60 {
        return format!("{} min", minutes.max(1));
    }
    let hours = (minutes as f64 / 60.0).round() as i64;
    if hours < 24 {
        return format!("{hours} hr");
    }
    let days = (hours as f64 / 24.0).round() as i64;
    if days < 31 {
        return if days == 1 { "1 day".into() } else { format!("{days} days") };
    }
    let months = (days as f64 / 30.4).round() as i64;
    if months < 12 {
        return format!("{months} mo");
    }
    format!("{} yr", (days as f64 / 365.0).round() as i64)
}

fn schedule(card: Option<Card>, rating: i64, now: i64) -> (Card, ReviewLog) {
    let current = card.unwrap_or(Card {
        state: 0,
        stability: 0.0,
        difficulty: 0.0,
        due_at: now,
        last_review_at: 0,
        reps: 0,
        lapses: 0,
        learning_steps: 0,
        scheduled_days: 0,
        last_rating: 0,
    });
    let is_new = card.is_none() || current.state == 0 || current.last_review_at == 0 || current.stability < S_MIN;
    let elapsed = if is_new {
        0
    } else {
        date_diff_days(current.last_review_at, now)
    };
    let log = ReviewLog {
        rating,
        state: if is_new { 0 } else { current.state },
        elapsed_days: elapsed,
        scheduled_days: if is_new { 0 } else { current.scheduled_days },
    };
    let (stability, difficulty) = next_ds(
        if is_new { 0.0 } else { current.stability },
        if is_new { 0.0 } else { current.difficulty },
        if is_new { 0 } else { elapsed },
        rating,
    );
    let mut intervals = [1i64; 4];
    for grade in 1..=4 {
        let (s, _) = next_ds(
            if is_new { 0.0 } else { current.stability },
            if is_new { 0.0 } else { current.difficulty },
            if is_new { 0 } else { elapsed },
            grade,
        );
        intervals[(grade - 1) as usize] = next_interval(s);
    }
    // Long-term scheduler keeps the four buttons strictly ordered.
    intervals[0] = intervals[0].min(intervals[1]);
    intervals[1] = intervals[1].max(intervals[0] + 1);
    intervals[2] = intervals[2].max(intervals[1] + 1);
    intervals[3] = intervals[3].max(intervals[2] + 1);
    let scheduled_days = intervals[(rating - 1) as usize];
    let mut lapses = current.lapses;
    if !is_new && rating == 1 {
        lapses += 1;
    }
    (
        Card {
            state: 2,
            stability,
            difficulty,
            due_at: now + scheduled_days * DAY_MS,
            last_review_at: now,
            reps: current.reps + 1,
            lapses,
            learning_steps: 0,
            scheduled_days,
            last_rating: rating,
        },
        log,
    )
}

fn next_ds(stability: f64, difficulty: f64, elapsed_days: i64, rating: i64) -> (f64, f64) {
    if difficulty == 0.0 && stability == 0.0 {
        return (
            init_stability(rating),
            clamp(init_difficulty(rating), 1.0, 10.0),
        );
    }
    let retrievability = forgetting_curve(elapsed_days as f64, stability);
    let next_stability = if rating == 1 {
        let after_fail = next_forget_stability(difficulty, stability, retrievability);
        // enable_short_term is false, so the floor is the current stability.
        clamp(round_to(stability, 8), S_MIN, after_fail)
    } else {
        next_recall_stability(difficulty, stability, retrievability, rating)
    };
    (next_stability, next_difficulty(difficulty, rating))
}

fn init_stability(rating: i64) -> f64 {
    W[(rating - 1) as usize].max(0.1)
}

fn init_difficulty(rating: i64) -> f64 {
    round_to(W[4] - ((rating - 1) as f64 * W[5]).exp() + 1.0, 8)
}

fn next_difficulty(difficulty: f64, rating: i64) -> f64 {
    let delta = -W[6] * (rating - 3) as f64;
    let next = difficulty + linear_damping(delta, difficulty);
    clamp(mean_reversion(init_difficulty(4), next), 1.0, 10.0)
}

fn linear_damping(delta: f64, old: f64) -> f64 {
    round_to(delta * (10.0 - old) / 9.0, 8)
}

fn mean_reversion(init: f64, current: f64) -> f64 {
    round_to(W[7] * init + (1.0 - W[7]) * current, 8)
}

fn next_recall_stability(difficulty: f64, stability: f64, retrievability: f64, rating: i64) -> f64 {
    let hard = if rating == 2 { W[15] } else { 1.0 };
    let easy = if rating == 4 { W[16] } else { 1.0 };
    let value = stability
        * (1.0
            + W[8].exp()
                * (11.0 - difficulty)
                * stability.powf(-W[9])
                * (((1.0 - retrievability) * W[10]).exp() - 1.0)
                * hard
                * easy);
    round_to(clamp(value, S_MIN, S_MAX), 8)
}

fn next_forget_stability(difficulty: f64, stability: f64, retrievability: f64) -> f64 {
    let value = W[11]
        * difficulty.powf(-W[12])
        * ((stability + 1.0).powf(W[13]) - 1.0)
        * ((1.0 - retrievability) * W[14]).exp();
    round_to(clamp(value, S_MIN, S_MAX), 8)
}

fn forgetting_curve(elapsed_days: f64, stability: f64) -> f64 {
    let (decay, factor) = decay_factor();
    round_to((1.0 + factor * elapsed_days / stability).powf(decay), 8)
}

fn next_interval(stability: f64) -> i64 {
    let raw = (stability * interval_modifier()).round() as i64;
    raw.clamp(1, MAXIMUM_INTERVAL)
}

fn decay_factor() -> (f64, f64) {
    let decay = -W[20];
    let factor = round_to((decay.recip() * 0.9_f64.ln()).exp() - 1.0, 8);
    (decay, factor)
}

fn interval_modifier() -> f64 {
    let (decay, factor) = decay_factor();
    round_to((REQUEST_RETENTION.powf(1.0 / decay) - 1.0) / factor, 8)
}

fn date_diff_days(last_ms: i64, now_ms: i64) -> i64 {
    let last = chrono::DateTime::from_timestamp_millis(last_ms)
        .unwrap_or_default()
        .date_naive();
    let now = chrono::DateTime::from_timestamp_millis(now_ms)
        .unwrap_or_default()
        .date_naive();
    (now - last).num_days()
}

fn round_to(num: f64, decimals: u32) -> f64 {
    let factor = 10_f64.powi(decimals as i32);
    (num * factor).round() / factor
}

fn clamp(value: f64, min: f64, max: f64) -> f64 {
    value.min(max).max(min)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn approx(actual: f64, expected: f64) {
        assert!((actual - expected).abs() < 1e-6, "{actual} != {expected}");
    }

    #[test]
    fn first_ratings_match_ts_fsrs() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-01-01T12:00:00Z")
            .unwrap()
            .timestamp_millis();
        let cases = [
            (1, 1, 0.212, 6.4133),
            (2, 2, 1.2931, 5.11217071),
            (3, 3, 2.3065, 2.11810397),
            (4, 8, 8.2956, 1.0),
        ];
        for (rating, days, stability, difficulty) in cases {
            let (card, _) = rate(None, rating, now).unwrap();
            assert_eq!(card.due_at, now + days * DAY_MS);
            assert_eq!(card.state, 2);
            assert_eq!(card.reps, 1);
            assert_eq!(card.lapses, 0);
            assert_eq!(card.scheduled_days, days);
            approx(card.stability, stability);
            approx(card.difficulty, difficulty);
        }
    }

    #[test]
    fn a_later_good_review_matches_ts_fsrs() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-01-01T12:00:00Z")
            .unwrap()
            .timestamp_millis();
        let (first, _) = rate(None, 3, now).unwrap();
        let (second, _) = rate(Some(first), 3, now + 10 * DAY_MS).unwrap();
        assert_eq!(second.scheduled_days, 25);
        assert_eq!(second.reps, 2);
        approx(second.stability, 25.10871981);
        approx(second.difficulty, 2.11121424);
    }
}
