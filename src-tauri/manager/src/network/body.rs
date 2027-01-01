use super::deadline::Deadline;
use super::http::{
    read_head, read_line, read_trailers, trim_ows, Framing, Head, ORIGIN_HEADER_LIMIT,
};
use super::{fetch, limit, subscription_fault};
use crate::model::{Api, MAX_SAFE_INTEGER};
use brotli::{BrotliDecompressStream, BrotliResult, BrotliState, HeapAlloc};
use flate2::{bufread::MultiGzDecoder, Decompress, FlushDecompress, Status};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::io::{self, BufRead, BufReader, Read};

const BODY_BYTES: usize = 4 * 1024 * 1024;
const BLOCK: usize = 8 * 1024;

pub(super) struct Budget {
    pub(super) wire: usize,
    pub(super) decoded: usize,
}

impl Default for Budget {
    fn default() -> Self {
        Self {
            wire: BODY_BYTES,
            decoded: BODY_BYTES,
        }
    }
}

pub(super) fn download_body(
    reader: &mut BufReader<impl Read>,
    budget: &mut Budget,
    deadline: &Deadline,
) -> Api<(String, Option<Value>)> {
    let head = read_head(reader, ORIGIN_HEADER_LIMIT).map_err(|_| fetch())?;
    match head.status {
        200 => {}
        401 | 403 => return Err(subscription_fault("SUBSCRIPTION_AUTH")),
        _ => return Err(fetch()),
    }

    match head.framing {
        Framing::Length(size) if size > budget.wire => return Err(limit()),
        Framing::Unframed => return Err(fetch()),
        _ => {}
    }
    let encoding = Encoding::parse(head.single("content-encoding").map_err(|_| fetch())?)?;
    let mut wire = Vec::new();
    match head.framing {
        Framing::Length(size) => read_wire(reader, &mut wire, size, budget, deadline)?,
        Framing::Chunked => loop {
            deadline.check().map_err(|_| fetch())?;
            let line = read_line(reader, BLOCK).map_err(|_| fetch())?;
            let size = match httparse::parse_chunk_size(&line) {
                Ok(httparse::Status::Complete((count, size))) if count == line.len() => size,
                _ => return Err(fetch()),
            };
            if size == 0 {
                read_trailers(reader).map_err(|_| fetch())?;
                break;
            }
            read_wire(
                reader,
                &mut wire,
                usize::try_from(size).map_err(|_| limit())?,
                budget,
                deadline,
            )?;
            let mut end = [0; 2];
            reader.read_exact(&mut end).map_err(|_| fetch())?;
            if end != *b"\r\n" {
                return Err(fetch());
            }
        },
        Framing::Unframed => return Err(fetch()),
    }
    // Drop this one-response connection after framing. Extra buffered bytes
    // cannot be a second response to our single request.
    if !reader.buffer().is_empty() {
        return Err(fetch());
    }
    let inflated = decode(wire, encoding, budget, deadline)?;
    let mut text =
        String::from_utf8(inflated).map_err(|_| subscription_fault("SUBSCRIPTION_FORMAT"))?;
    if text.starts_with('\u{feff}') {
        text.drain(..'\u{feff}'.len_utf8());
    }
    Ok((text, usage(&head)))
}

fn read_wire(
    reader: &mut impl Read,
    output: &mut Vec<u8>,
    size: usize,
    budget: &mut Budget,
    deadline: &Deadline,
) -> Api<()> {
    if size > budget.wire {
        return Err(limit());
    }
    let mut buffer = [0; BLOCK];
    let mut left = size;
    while left > 0 {
        deadline.check().map_err(|_| fetch())?;
        let next = left.min(buffer.len());
        reader
            .read_exact(&mut buffer[..next])
            .map_err(|_| fetch())?;
        output.extend_from_slice(&buffer[..next]);
        budget.wire -= next;
        left -= next;
    }
    Ok(())
}

enum Encoding {
    Identity,
    Gzip,
    Deflate,
    Brotli,
}

impl Encoding {
    fn parse(header: Option<&[u8]>) -> Api<Self> {
        let Some(header) = header else {
            return Ok(Self::Identity);
        };
        match trim_ows(header).to_ascii_lowercase().as_slice() {
            b"identity" => Ok(Self::Identity),
            b"gzip" | b"x-gzip" => Ok(Self::Gzip),
            b"deflate" => Ok(Self::Deflate),
            b"br" => Ok(Self::Brotli),
            _ => Err(fetch()),
        }
    }
}

fn decode(
    wire: Vec<u8>,
    encoding: Encoding,
    budget: &mut Budget,
    deadline: &Deadline,
) -> Api<Vec<u8>> {
    deadline.check().map_err(|_| fetch())?;
    match encoding {
        Encoding::Identity => {
            budget.decoded = budget.decoded.checked_sub(wire.len()).ok_or_else(limit)?;
            Ok(wire)
        }
        Encoding::Gzip => {
            let mut decoder = MultiGzDecoder::new(CheckedInput {
                bytes: &wire,
                deadline,
            });
            let mut output = Vec::new();
            let mut buffer = [0; BLOCK];
            loop {
                deadline.check().map_err(|_| fetch())?;
                let count = decoder.read(&mut buffer).map_err(|_| fetch())?;
                if count == 0 {
                    return Ok(output);
                }
                append(&mut output, &buffer[..count], budget)?;
            }
        }
        Encoding::Deflate => inflate(&wire, budget, deadline),
        Encoding::Brotli => brotli(&wire, budget, deadline),
    }
}

fn inflate(wire: &[u8], budget: &mut Budget, deadline: &Deadline) -> Api<Vec<u8>> {
    let mut inflater = Decompress::new(true);
    let mut output = Vec::new();
    let mut buffer = [0; BLOCK];
    let mut input_offset = 0;
    loop {
        deadline.check().map_err(|_| fetch())?;
        let total_out = inflater.total_out();
        let end = (input_offset + BLOCK).min(wire.len());
        let status = inflater
            .decompress(&wire[input_offset..end], &mut buffer, FlushDecompress::None)
            .map_err(|_| fetch())?;
        let used = inflater.total_in() as usize;
        let written = (inflater.total_out() - total_out) as usize;
        append(&mut output, &buffer[..written], budget)?;
        if status == Status::StreamEnd {
            return if used == wire.len() {
                Ok(output)
            } else {
                Err(fetch())
            };
        }
        if used == input_offset && written == 0 {
            return Err(fetch());
        }
        input_offset = used;
    }
}

fn brotli(wire: &[u8], budget: &mut Budget, deadline: &Deadline) -> Api<Vec<u8>> {
    let mut decoder = BrotliState::new_strict(
        HeapAlloc::default(),
        HeapAlloc::default(),
        HeapAlloc::default(),
    );
    let mut output = Vec::new();
    let mut buffer = [0; BLOCK];
    let mut input_offset = 0;
    let mut total_out = 0;
    loop {
        deadline.check().map_err(|_| fetch())?;
        let previous_input = input_offset;
        let end = (input_offset + BLOCK).min(wire.len());
        let mut available_input = end - input_offset;
        let mut available_output = buffer.len();
        let mut written = 0;
        let status = BrotliDecompressStream(
            &mut available_input,
            &mut input_offset,
            &wire[..end],
            &mut available_output,
            &mut written,
            &mut buffer,
            &mut total_out,
            &mut decoder,
        );
        append(&mut output, &buffer[..written], budget)?;
        match status {
            BrotliResult::ResultSuccess if input_offset == wire.len() => return Ok(output),
            BrotliResult::NeedsMoreInput | BrotliResult::NeedsMoreOutput
                if previous_input != input_offset || written != 0 => {}
            _ => return Err(fetch()),
        }
    }
}

fn append(output: &mut Vec<u8>, bytes: &[u8], budget: &mut Budget) -> Api<()> {
    budget.decoded = budget.decoded.checked_sub(bytes.len()).ok_or_else(limit)?;
    output.extend_from_slice(bytes);
    Ok(())
}

struct CheckedInput<'a> {
    bytes: &'a [u8],
    deadline: &'a Deadline,
}

impl Read for CheckedInput<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let count = self.fill_buf()?.read(buffer)?;
        self.consume(count);
        Ok(count)
    }
}

impl BufRead for CheckedInput<'_> {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        self.deadline.check()?;
        Ok(&self.bytes[..self.bytes.len().min(BLOCK)])
    }

    fn consume(&mut self, amount: usize) {
        self.bytes = &self.bytes[amount..];
    }
}

fn usage(head: &Head) -> Option<Value> {
    let mut primary = head.values("subscription-userinfo").peekable();
    let fields = if primary.peek().is_some() {
        primary.collect::<Vec<_>>()
    } else {
        head.values("x-subscription-userinfo").collect::<Vec<_>>()
    };
    let raw: String = fields
        .join(b", ".as_slice())
        .into_iter()
        .map(char::from)
        .collect();
    let raw = raw.trim();
    let fields = if let Some((prefix, rest)) = raw.split_once(':') {
        if matches!(
            prefix.trim_end().to_ascii_lowercase().as_str(),
            "subscription-userinfo" | "x-subscription-userinfo" | "userinfo"
        ) {
            rest
        } else {
            raw
        }
    } else {
        raw
    };
    let mut usage = Map::new();
    let mut seen = HashSet::new();
    for part in fields.split(';') {
        let Some((key, value)) = part.trim().split_once('=') else {
            continue;
        };
        let key = key.trim_end().to_ascii_lowercase();
        if !matches!(key.as_str(), "upload" | "download" | "total" | "expire") {
            continue;
        }
        if !seen.insert(key.clone()) {
            usage.remove(&key);
            continue;
        }
        let value = value.trim_start();
        if !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()) {
            if let Ok(number) = value.parse::<u64>() {
                if number <= MAX_SAFE_INTEGER {
                    usage.insert(key, Value::from(number));
                }
            }
        }
    }
    (!usage.is_empty()).then_some(Value::Object(usage))
}
