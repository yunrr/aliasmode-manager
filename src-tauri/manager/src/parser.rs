//! Subscription content parsing. Transport and catalog reconciliation are separate.

use crate::model::{Api, Cancel, Fault, Payload, MAX_NODES_PER_SOURCE as MAX_NODES};
use base64::{engine::general_purpose, Engine as _};

mod document;
mod link;
mod yaml;

#[cfg(test)]
mod tests;

pub struct Parsed {
    pub payload: Payload,
    pub providers: Vec<String>,
}

const MAX_LINK: usize = 8_192;

pub fn parse(text: &str, cancel: &Cancel) -> Api<Parsed> {
    document::parse(text, cancel)
}

fn format() -> Fault {
    Fault::new("SUBSCRIPTION_FORMAT", "subscription")
}

fn limit() -> Fault {
    Fault::new("SUBSCRIPTION_LIMIT", "subscription")
}

fn empty() -> Fault {
    Fault::new("SUBSCRIPTION_EMPTY", "subscription")
}

fn trim(text: &str) -> &str {
    text.trim_matches(js_whitespace)
}

fn js_whitespace(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

fn decode_base64(text: &str) -> Api<String> {
    let data = text.trim_end_matches('=');
    let padding = text.len() - data.len();
    let required = (4 - data.len() % 4) % 4;
    if data.is_empty() || required == 3 || (padding != 0 && padding != required) {
        return Err(format());
    }
    let engine = if data.contains(['-', '_']) {
        &general_purpose::URL_SAFE_NO_PAD
    } else {
        &general_purpose::STANDARD_NO_PAD
    };
    let bytes = engine.decode(data).map_err(|_| format())?;
    String::from_utf8(bytes).map_err(|_| format())
}

fn first_hopping_port(value: &str) -> Option<u16> {
    if value.len() > MAX_LINK {
        return None;
    }
    fn port(text: &str) -> Option<u16> {
        if text.starts_with('0') || !text.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        text.parse().ok()
    }
    let mut first = None;
    for segment in value.split(',') {
        let (start, end) = segment.split_once('-').unwrap_or((segment, segment));
        let start = port(start)?;
        if start > port(end)? {
            return None;
        }
        first.get_or_insert(start);
    }
    first
}
