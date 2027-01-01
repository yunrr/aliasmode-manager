use super::MAX_SAFE_INTEGER;
use chrono::NaiveDate;
use percent_encoding::percent_decode_str;
use regex::Regex;
use serde_json::{Map, Value};
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::LazyLock;
use url::{Host, Url};

static UUID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)\A(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)\z").expect("fixed UUID regex")
});
static DATE_TIME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A([0-9]{4}-[0-9]{2}-[0-9]{2})T(?:[01][0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9](?:\.[0-9]+)?)?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\z")
        .expect("fixed date-time regex")
});
static PING_AUTHORITY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A(?i-u:https)://(\[[^\]]+\]|[^:/?#]+)(?::[0-9]+)?(?:/|\z)")
        .expect("fixed HTTPS authority regex")
});
static CONTROL_OR_FORMAT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\p{Cc}\p{Cf}]").expect("fixed URL control regex"));
static DISPLAY_CONTROL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\p{Cc}\p{Bidi_Control}]").expect("fixed display control regex"));
static DISPLAY_LOCATOR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)://|(?-u:\b)[a-z]:[\\/]|\\\\|(?:\A|[\s"'\(\[])[\\/]|(?-u:\b)www\.|(?:\A|\s)[^\s:@]+:[^\s@]+@"#)
        .expect("fixed display locator regex")
});
static DISPLAY_CREDENTIAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?-u:\b)(?:(?:token|pass(?:word|wd)?|secret|api[-_ ]?key|private[-_ ]?key|authorization|cookie)\s*[:=]|bearer\s+\S|[0-9a-f]{64}(?-u:\b))")
        .expect("fixed display credential regex")
});
static NAMED_LOCAL_PATH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:\.{1,2}|~[\p{L}\p{M}\p{N}_.-]*)[\\/]|(?:\A|[^\p{L}\p{M}\p{N}])(?:[\\/]|[a-z]:[^\s])")
        .expect("fixed local path regex")
});
static PARENT_SEGMENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:\A|[\\/] *)\.\.(?: *[\\/]|\z)").expect("fixed parent segment regex")
});

pub(super) fn valid_uuid(value: &str) -> bool {
    UUID.is_match(value)
}

pub(super) fn valid_date_time(value: &str) -> bool {
    DATE_TIME
        .captures(value)
        .is_some_and(|parts| NaiveDate::parse_from_str(&parts[1], "%Y-%m-%d").is_ok())
}

pub(super) fn within_length(value: &str, max: usize) -> bool {
    value.encode_utf16().take(max + 1).count() <= max
}

pub(super) fn js_space(value: char) -> bool {
    matches!(value, '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub(super) fn valid_name(value: &str) -> bool {
    within_length(value, 128) && !value.trim_matches(js_space).is_empty()
}

pub(super) fn valid_interval(minutes: u64) -> bool {
    minutes == 0 || (15..=10_080).contains(&minutes)
}

type Field<'a> = (&'a str, fn(&Value) -> bool);

pub(super) fn fields(value: &Value, required: &[Field<'_>], optional: &[Field<'_>]) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    required
        .iter()
        .all(|(name, test)| object.get(*name).is_some_and(test))
        && object.iter().all(|(name, value)| {
            required.iter().any(|(field, _)| field == name)
                || optional
                    .iter()
                    .any(|(field, test)| field == name && test(value))
        })
}

pub(super) fn uuid_value(value: &Value) -> bool {
    value.as_str().is_some_and(valid_uuid)
}

pub(super) fn port_value(value: &Value) -> bool {
    value
        .as_u64()
        .is_some_and(|port| (1..=65_535).contains(&port))
}

pub(super) fn valid_revision(revision: u64) -> bool {
    revision <= MAX_SAFE_INTEGER
}

pub(super) fn valid_route(value: &Value) -> bool {
    // Match the discriminator before checking each variant's exact field set.
    let mode = ("mode", Value::is_string as fn(&Value) -> bool);
    match value.get("mode").and_then(Value::as_str) {
        Some("direct") => fields(value, &[mode], &[]),
        Some("node") => fields(value, &[mode, ("nodeId", uuid_value)], &[]),
        Some("local") => fields(
            value,
            &[
                mode,
                ("protocol", |protocol| {
                    matches!(protocol.as_str(), Some("http" | "socks5"))
                }),
                ("port", port_value),
            ],
            &[],
        ),
        _ => false,
    }
}

pub(super) fn valid_usage(value: &Value) -> bool {
    value.as_object().is_some_and(|usage| {
        !usage.is_empty()
            && usage.iter().all(|(key, value)| {
                matches!(key.as_str(), "upload" | "download" | "total" | "expire")
                    && value.as_u64().is_some_and(valid_revision)
            })
    })
}

fn unsafe_display(value: &str) -> bool {
    DISPLAY_CONTROL.is_match(value)
        || DISPLAY_LOCATOR.is_match(value)
        || DISPLAY_CREDENTIAL.is_match(value)
}

pub fn safe_text(text: &str, hidden: &str) -> String {
    if unsafe_display(text) { hidden } else { text }.to_owned()
}

fn remove_spaced_slashes(value: &str, is_word: impl Fn(char) -> bool, divider: &str) -> String {
    let mut readable = String::with_capacity(value.len());
    let mut rest = value;
    while let Some((left, right)) = rest.split_once('/') {
        let left_word = left.trim_end_matches(' ');
        let right_word = right.trim_start_matches(' ');
        if left_word.len() < left.len()
            && right_word.len() < right.len()
            && left_word.chars().next_back().is_some_and(&is_word)
            && right_word.chars().next().is_some_and(&is_word)
        {
            readable.push_str(left_word);
            readable.push_str(divider);
            rest = right_word;
        } else {
            readable.push_str(left);
            readable.push('/');
            rest = right;
        }
    }
    readable.push_str(rest);
    readable
}

static LETTER_MARK_NUMBER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\A[\p{L}\p{M}\p{N}]\z").expect("fixed word character regex"));

pub fn safe_description(text: &str) -> String {
    let readable = remove_spaced_slashes(
        text,
        |ch| LETTER_MARK_NUMBER.is_match(ch.encode_utf8(&mut [0; 4])),
        " ",
    );
    let probe = if readable.contains(['/', '\\']) {
        text
    } else {
        &readable
    };
    if NAMED_LOCAL_PATH.is_match(probe) || unsafe_display(probe) {
        "描述内容已隐藏".to_owned()
    } else {
        text.to_owned()
    }
}

pub(super) fn valid_group(value: &str) -> bool {
    if !within_length(value, 128) || DISPLAY_CONTROL.is_match(value) {
        return false;
    }
    let group = value.trim_matches(js_space);
    if PARENT_SEGMENT.is_match(group) {
        return false;
    }
    let readable = remove_spaced_slashes(
        group,
        |ch| !js_space(ch) && ch != '/' && ch != '\\',
        " divider ",
    );
    !NAMED_LOCAL_PATH.is_match(&readable) && !unsafe_display(&readable)
}

pub fn valid_subscription_url(value: &str) -> bool {
    let Some(authority) = https_authority(value) else {
        return false;
    };
    within_length(value, 8192)
        && !authority.contains('@')
        && !value.contains(['\\', '#'])
        && !value.chars().any(js_space)
        && !CONTROL_OR_FORMAT.is_match(value)
        && Url::parse(value).is_ok_and(|url| url.scheme() == "https" && url.has_host())
}

fn https_authority(value: &str) -> Option<&str> {
    let (prefix, rest) = value.split_at_checked(8)?;
    if !prefix.eq_ignore_ascii_case("https://") {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?;
    (!authority.is_empty()).then_some(authority)
}

pub fn valid_ping_url(value: &str) -> bool {
    if !within_length(value, 2048)
        || value.contains(['\\', '?', '#'])
        || value.chars().any(js_space)
        || CONTROL_OR_FORMAT.is_match(value)
    {
        return false;
    }
    let Some(raw) = PING_AUTHORITY.captures(value) else {
        return false;
    };
    let raw_host = &raw[1];
    if raw_host.contains(['@', '%']) || !valid_percent_encoding(value) {
        return false;
    }
    let Ok(url) = Url::parse(value) else {
        return false;
    };
    url.port().is_none()
        && match url.host() {
            Some(Host::Ipv4(ip)) => ip.to_string() == raw_host && public_v4(ip),
            Some(Host::Ipv6(ip)) => public_v6(ip),
            Some(Host::Domain(domain)) => public_domain(domain),
            None => false,
        }
}

fn valid_percent_encoding(value: &str) -> bool {
    if value
        .as_bytes()
        .split(|byte| *byte == b'%')
        .skip(1)
        .any(|suffix| {
            !suffix
                .get(..2)
                .is_some_and(|digits| digits.iter().all(u8::is_ascii_hexdigit))
        })
    {
        return false;
    }
    percent_decode_str(value)
        .decode_utf8()
        .is_ok_and(|decoded| !CONTROL_OR_FORMAT.is_match(&decoded))
}

fn public_v4(ip: Ipv4Addr) -> bool {
    !matches!(
        ip.octets(),
        [0 | 10 | 127 | 224..=255, ..]
            | [100, 64..=127, ..]
            | [169, 254, ..]
            | [172, 16..=31, ..]
            | [192, 168, ..]
            | [192, 0, 0 | 2, _]
            | [192, 31, 196, _]
            | [192, 52, 193, _]
            | [192, 88, 99, _]
            | [192, 175, 48, _]
            | [198, 18 | 19, ..]
            | [198, 51, 100, _]
            | [203, 0, 113, _]
    )
}

fn public_v6(ip: Ipv6Addr) -> bool {
    let [first, second, third, ..] = ip.segments();
    (0x2000..=0x3fff).contains(&first)
        && !matches!(
            (first, second, third),
            (0x2001, 0..=0x01ff | 0x0db8, _)
                | (0x2002, _, _)
                | (0x2620, 0x004f, 0x8000)
                | (0x3fff, 0..=0x0fff, _)
        )
}

fn public_domain(domain: &str) -> bool {
    let domain = domain.strip_suffix('.').unwrap_or(domain);
    let Some((_, last)) = domain.rsplit_once('.') else {
        return false;
    };
    domain.len() <= 253
        && !matches!(
            last,
            "localhost"
                | "local"
                | "localdomain"
                | "internal"
                | "onion"
                | "test"
                | "invalid"
                | "example"
        )
        && domain != "home.arpa"
        && !domain.ends_with(".home.arpa")
        && domain.split('.').all(|label| {
            let bytes = label.as_bytes();
            bytes.len() <= 63
                && bytes.first().is_some_and(u8::is_ascii_alphanumeric)
                && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
                && bytes
                    .iter()
                    .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
        })
}

pub(super) fn safe_json_object(value: &Value, depth: usize) -> bool {
    value
        .as_object()
        .is_some_and(|object| visit_object(object, depth))
}

fn visit_object(object: &Map<String, Value>, depth: usize) -> bool {
    depth <= 64
        && object.iter().all(|(key, value)| {
            !matches!(key.as_str(), "__proto__" | "constructor" | "prototype")
                && visit_json(value, depth + 1)
        })
}

fn visit_json(value: &Value, depth: usize) -> bool {
    depth <= 64
        && match value {
            Value::Object(object) => visit_object(object, depth),
            Value::Array(items) => items.iter().all(|item| visit_json(item, depth + 1)),
            _ => true,
        }
}
