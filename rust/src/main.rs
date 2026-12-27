// DisplayForge Rust assessment helper by A.R.J.
// Reads xrandr --query-format text on stdin and prints one JSON line:
// {"outputs":N,"connected":N,"modes":N,"checksum":N}.
// Used only to measure Rust against the JavaScript parser in core.js on
// identical input with identical output. See docs/RUST_ASSESSMENT.md.
use std::io::{self, Read};

fn is_output_name(s: &str) -> bool {
    // Mirrors core.js OUTPUT_RE + extra rules.
    if s.is_empty() || s.len() > 32 || s.starts_with('-') || s.contains("..")
        || s.ends_with('.') || s.ends_with('-') {
        return false;
    }
    let mut chars = s.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() => {}
        _ => return false,
    }
    s.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
}

fn parse_mode(s: &str) -> Option<(u64, u64)> {
    // Mirrors core.js parseModeName: WxH[i], 320..=16384 x 200..=16384.
    let body = s.strip_suffix('i').unwrap_or(s);
    let (w, h) = body.split_once('x')?;
    if w.len() < 3 || w.len() > 5 || h.len() < 3 || h.len() > 5 {
        return None;
    }
    if !w.chars().all(|c| c.is_ascii_digit()) || !h.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let width: u64 = w.parse().ok()?;
    let height: u64 = h.parse().ok()?;
    if !(320..=16384).contains(&width) || !(200..=16384).contains(&height) {
        return None;
    }
    Some((width, height))
}

fn main() {
    let mut text = String::new();
    if io::stdin().read_to_string(&mut text).is_err() {
        println!("{{\"outputs\":0,\"connected\":0,\"modes\":0,\"checksum\":0}}");
        return;
    }
    let mut outputs: u64 = 0;
    let mut connected: u64 = 0;
    let mut modes: u64 = 0;
    let mut checksum: u64 = 0;
    let mut in_output = false;
    let mut modes_this_output: u64 = 0;
    let mut seen_modes: Vec<String> = Vec::new();

    for line in text.lines() {
        if line.starts_with("Screen ") {
            continue;
        }
        if !line.is_empty() && !line.starts_with(char::is_whitespace) {
            // Output header: NAME connected|disconnected ...
            let fields: Vec<&str> = line.split_whitespace().collect();
            in_output = false;
            if fields.len() >= 2
                && (fields[1] == "connected" || fields[1] == "disconnected")
                && is_output_name(fields[0])
                && outputs < 64
            {
                outputs += 1;
                if fields[1] == "connected" {
                    connected += 1;
                }
                in_output = true;
                modes_this_output = 0;
                seen_modes.clear();
            }
            continue;
        }
        if in_output {
            let fields: Vec<&str> = line.split_whitespace().collect();
            if fields.len() < 2 {
                continue;
            }
            if let Some((width, height)) = parse_mode(fields[0]) {
                // At least one valid rate is required, as in core.js.
                // Same 64 rate-token examination bound as core.js.
                let has_rate = fields[1..].iter().take(64).any(|token| {
                    let rate = token.trim_end_matches(['*', '+']);
                    rate.parse::<f64>().map(|hz| (1.0..=1000.0).contains(&hz)).unwrap_or(false)
                });
                if !has_rate {
                    continue;
                }
                if seen_modes.iter().any(|m| m == fields[0]) {
                    continue; // core.js merges duplicate mode lines
                }
                if modes_this_output >= 512 {
                    continue;
                }
                seen_modes.push(fields[0].to_string());
                modes_this_output += 1;
                modes += 1;
                checksum = checksum.wrapping_add(width * 100000 + height);
            }
        }
    }
    println!(
        "{{\"outputs\":{},\"connected\":{},\"modes\":{},\"checksum\":{}}}",
        outputs, connected, modes, checksum
    );
}
