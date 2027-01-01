use super::{format, limit, units};
use crate::model::{Api, Cancel, MAX_SAFE_INTEGER};
use regex::Regex;
use serde_json::{Number, Value};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::LazyLock;
use yaml_rust2::parser::{Event, Parser, Tag};
use yaml_rust2::scanner::{Scanner, TScalarStyle, Token, TokenType};

const MAX_TOKENS: usize = 650_000;
const MAX_SYNTAX_DEPTH: usize = 64;
const MAX_DEPTH: usize = 32;
const MAX_NODES: usize = 200_000;
const MAX_TEXT: usize = 8 * 1024 * 1024;
const YAML_TAG: &str = "tag:yaml.org,2002:";

static DECIMAL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\A[-+]?[0-9]+\z").expect("YAML decimal integer"));
static REAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?\z")
        .expect("YAML finite decimal")
});

pub(super) type Entry = Rc<Node>;
type Fields = Vec<(String, Entry)>;

pub(super) enum Node {
    Atom(Value),
    Sequence(Vec<Entry>),
    Mapping(Fields),
}

impl Node {
    pub(super) fn mapping(&self) -> Option<&[(String, Entry)]> {
        match self {
            Self::Mapping(fields) => Some(fields),
            _ => None,
        }
    }

    pub(super) fn sequence(&self) -> Option<&[Entry]> {
        match self {
            Self::Sequence(items) => Some(items),
            _ => None,
        }
    }

    pub(super) fn field(&self, name: &str) -> Option<&Self> {
        self.mapping()?
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_ref())
    }

    pub(super) fn text(&self) -> Option<&str> {
        match self {
            Self::Atom(Value::String(text)) => Some(text),
            _ => None,
        }
    }

    pub(super) fn integer(&self) -> Option<u64> {
        match self {
            Self::Atom(value) => value.as_u64(),
            _ => None,
        }
    }

    pub(super) fn is_bool(&self) -> bool {
        matches!(self, Self::Atom(Value::Bool(_)))
    }

    pub(super) fn is_null(&self) -> bool {
        matches!(self, Self::Atom(Value::Null))
    }

    pub(super) fn to_json(&self) -> Value {
        match self {
            Self::Atom(value) => value.clone(),
            Self::Sequence(items) => {
                Value::Array(items.iter().map(|item| item.to_json()).collect())
            }
            Self::Mapping(fields) => Value::Object(
                fields
                    .iter()
                    .map(|(key, value)| (key.clone(), value.to_json()))
                    .collect(),
            ),
        }
    }
}

pub(super) fn parse(input: &str, cancel: &Cancel) -> Api<Entry> {
    check_syntax_budget(input, cancel)?;
    let mut reader = Reader {
        parser: Parser::new_from_str(input),
        anchors: HashMap::new(),
        budget: Budget {
            cancel,
            nodes: 0,
            text: 0,
        },
    };
    if !matches!(reader.next()?, Event::StreamStart)
        || !matches!(reader.next()?, Event::DocumentStart)
    {
        return Err(format());
    }
    let event = reader.next()?;
    if !matches!(event, Event::MappingStart(..)) {
        return Err(format());
    }
    let root = reader.node(event, 0)?;
    if !matches!(reader.next()?, Event::DocumentEnd) || !matches!(reader.next()?, Event::StreamEnd)
    {
        return Err(format());
    }
    cancel.check()?;
    Ok(root)
}

// Bound the scanner independently of the expanded document and check syntax depth
// before recursive projection. The event pass imposes the tighter value depth.
fn check_syntax_budget(input: &str, cancel: &Cancel) -> Api<()> {
    let mut scanner = Scanner::new(input.chars());
    let mut depth = 0_usize;
    for count in 0.. {
        if count % 1024 == 0 {
            cancel.check()?;
        }
        let Some(Token(_, token)) = scanner.next_token().map_err(|_| format())? else {
            return Ok(());
        };
        if count >= MAX_TOKENS {
            return Err(limit());
        }
        match token {
            TokenType::FlowSequenceStart
            | TokenType::FlowMappingStart
            | TokenType::BlockSequenceStart
            | TokenType::BlockMappingStart => {
                depth += 1;
                if depth > MAX_SYNTAX_DEPTH {
                    return Err(limit());
                }
            }
            TokenType::FlowSequenceEnd | TokenType::FlowMappingEnd | TokenType::BlockEnd => {
                depth = depth.checked_sub(1).ok_or_else(format)?;
            }
            TokenType::VersionDirective(major, minor)
                if major != 1 || !(1..=2).contains(&minor) =>
            {
                return Err(format())
            }
            _ => {}
        }
    }
    unreachable!()
}

struct Budget<'a> {
    cancel: &'a Cancel,
    nodes: usize,
    text: usize,
}

impl Budget<'_> {
    fn spend(&mut self, depth: usize, text: usize) -> Api<()> {
        self.nodes += 1;
        self.text += text;
        if depth > MAX_DEPTH || self.nodes > MAX_NODES || self.text > MAX_TEXT {
            return Err(limit());
        }
        if self.nodes.is_multiple_of(1024) {
            self.cancel.check()?;
        }
        Ok(())
    }

    fn alias(&mut self, node: &Node, depth: usize) -> Api<()> {
        self.spend(depth, node.text().map_or(0, units))?;
        match node {
            Node::Sequence(items) => {
                for item in items {
                    self.alias(item, depth + 1)?;
                }
            }
            Node::Mapping(fields) => {
                for (key, value) in fields {
                    self.spend(depth + 1, units(key))?;
                    self.alias(value, depth + 1)?;
                }
            }
            Node::Atom(_) => {}
        }
        Ok(())
    }
}

struct Reader<'a> {
    parser: Parser<std::str::Chars<'a>>,
    anchors: HashMap<usize, Entry>,
    budget: Budget<'a>,
}

impl Reader<'_> {
    fn next(&mut self) -> Api<Event> {
        self.parser
            .next_token()
            .map(|(event, _)| event)
            .map_err(|_| format())
    }

    fn node(&mut self, event: Event, depth: usize) -> Api<Entry> {
        if depth > MAX_DEPTH {
            return Err(limit());
        }
        let (node, anchor) = match event {
            Event::Alias(anchor) => {
                // A recursive alias points at a collection whose closing event has not arrived.
                let target = self.anchors.get(&anchor).ok_or_else(format)?;
                self.budget.alias(target, depth)?;
                return Ok(Rc::clone(target));
            }
            Event::Scalar(text, style, anchor, tag) => {
                let node = Node::Atom(scalar(text, style, tag.as_ref())?);
                self.budget.spend(depth, node.text().map_or(0, units))?;
                (node, anchor)
            }
            Event::SequenceStart(anchor, tag) => {
                collection_tag(tag.as_ref(), "seq")?;
                self.budget.spend(depth, 0)?;
                let mut items = Vec::new();
                loop {
                    let event = self.next()?;
                    if matches!(event, Event::SequenceEnd) {
                        break;
                    }
                    items.push(self.node(event, depth + 1)?);
                }
                (Node::Sequence(items), anchor)
            }
            Event::MappingStart(anchor, tag) => {
                collection_tag(tag.as_ref(), "map")?;
                self.budget.spend(depth, 0)?;
                (Node::Mapping(self.mapping(depth)?), anchor)
            }
            _ => return Err(format()),
        };
        let node = Rc::new(node);
        if anchor != 0 {
            self.anchors.insert(anchor, Rc::clone(&node));
        }
        Ok(node)
    }

    fn mapping(&mut self, depth: usize) -> Api<Fields> {
        let mut explicit = HashSet::new();
        let mut fields = Vec::new();
        let mut merge = None;
        loop {
            let event = self.next()?;
            if matches!(event, Event::MappingEnd) {
                break;
            }
            let Event::Scalar(_, style, _, ref tag) = event else {
                return Err(format());
            };
            let merge_allowed = style == TScalarStyle::Plain && tag.is_none();
            let key = self.node(event, depth + 1)?;
            let key = key.text().ok_or_else(format)?;
            if matches!(key, "__proto__" | "prototype" | "constructor")
                || !explicit.insert(key.to_owned())
            {
                return Err(format());
            }
            let event = self.next()?;
            let value = self.node(event, depth + 1)?;
            if key == "<<" {
                if !merge_allowed {
                    return Err(format());
                }
                merge = Some(value);
            } else {
                fields.push((key.to_owned(), value));
            }
        }
        if let Some(merge) = merge {
            let sources = merge
                .sequence()
                .unwrap_or_else(|| std::slice::from_ref(&merge));
            for source in sources {
                for (key, value) in source.mapping().ok_or_else(format)? {
                    self.budget.spend(depth + 1, units(key))?;
                    if explicit.insert(key.to_owned()) {
                        fields.push((key.clone(), Rc::clone(value)));
                    }
                }
            }
        }
        Ok(fields)
    }
}

fn tag_name(tag: &Tag) -> Api<&str> {
    if tag.handle == YAML_TAG {
        Ok(&tag.suffix)
    } else if tag.handle.is_empty() {
        tag.suffix.strip_prefix(YAML_TAG).ok_or_else(format)
    } else {
        Err(format())
    }
}

fn collection_tag(tag: Option<&Tag>, kind: &str) -> Api<()> {
    if let Some(tag) = tag {
        if tag_name(tag)? != kind {
            return Err(format());
        }
    }
    Ok(())
}

fn scalar(text: String, style: TScalarStyle, tag: Option<&Tag>) -> Api<Value> {
    if let Some(tag) = tag {
        return match tag_name(tag)? {
            "str" => Ok(Value::String(text)),
            "null" => scalar_null(&text).then_some(Value::Null).ok_or_else(format),
            "bool" => scalar_bool(&text).map(Value::Bool).ok_or_else(format),
            "int" => resolve_integer(&text)?.ok_or_else(format),
            "float" => resolve_real(&text)?.ok_or_else(format),
            _ => Err(format()),
        };
    }
    if style != TScalarStyle::Plain {
        return Ok(Value::String(text));
    }
    if scalar_null(&text) {
        return Ok(Value::Null);
    }
    if let Some(boolean) = scalar_bool(&text) {
        return Ok(Value::Bool(boolean));
    }
    if let Some(integer) = resolve_integer(&text)? {
        return Ok(integer);
    }
    Ok(resolve_real(&text)?.unwrap_or(Value::String(text)))
}

fn scalar_null(text: &str) -> bool {
    matches!(text, "" | "~" | "null" | "Null" | "NULL")
}

fn scalar_bool(text: &str) -> Option<bool> {
    match text {
        "true" | "True" | "TRUE" => Some(true),
        "false" | "False" | "FALSE" => Some(false),
        _ => None,
    }
}

fn resolve_integer(text: &str) -> Api<Option<Value>> {
    if DECIMAL.is_match(text) {
        return Ok(Some(number(text.parse().map_err(|_| format())?)?));
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8)] {
        if let Some(digits) = text.strip_prefix(prefix) {
            if digits.is_empty() {
                return Ok(None);
            }
            let mut integer = 0.0;
            for digit in digits.chars() {
                let Some(digit) = digit.to_digit(radix) else {
                    return Ok(None);
                };
                integer = integer * f64::from(radix) + f64::from(digit);
            }
            return Ok(Some(number(integer)?));
        }
    }
    Ok(None)
}

fn resolve_real(text: &str) -> Api<Option<Value>> {
    if matches!(text, ".nan" | ".NaN" | ".NAN")
        || matches!(
            text.strip_prefix(['+', '-']).unwrap_or(text),
            ".inf" | ".Inf" | ".INF"
        )
    {
        return Err(format());
    }
    if REAL.is_match(text) {
        return Ok(Some(number(text.parse().map_err(|_| format())?)?));
    }
    Ok(None)
}

fn number(value: f64) -> Api<Value> {
    if value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER as f64 {
        return Ok(Value::from(value as i64));
    }
    Number::from_f64(value)
        .map(Value::Number)
        .ok_or_else(format)
}
