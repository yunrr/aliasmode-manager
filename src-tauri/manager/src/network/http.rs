use std::io::{self, BufRead};

pub(super) const ORIGIN_HEADER_LIMIT: usize = 16 * 1024;
pub(super) const CONNECT_HEADER_LIMIT: usize = 8 * 1024;
const HEADER_COUNT: usize = 2_000;

#[derive(Clone, Copy)]
pub(super) enum Framing {
    Length(usize),
    Chunked,
    Unframed,
}

pub(super) struct Head {
    pub(super) status: u16,
    pub(super) framing: Framing,
    headers: Vec<(String, Vec<u8>)>,
}

impl Head {
    fn parse_framing(&self) -> io::Result<Framing> {
        match (
            self.single("transfer-encoding")?,
            self.single("content-length")?,
        ) {
            (None, Some(length)) => {
                let length = trim_ows(length);
                if length.is_empty() || !length.iter().all(u8::is_ascii_digit) {
                    return Err(invalid());
                }
                let size = length.iter().fold(0usize, |size, byte| {
                    size.saturating_mul(10)
                        .saturating_add(usize::from(*byte - b'0'))
                });
                Ok(Framing::Length(size))
            }
            (Some(encoding), None) if trim_ows(encoding).eq_ignore_ascii_case(b"chunked") => {
                Ok(Framing::Chunked)
            }
            (None, None) => Ok(Framing::Unframed),
            _ => Err(invalid()),
        }
    }

    pub(super) fn single(&self, name: &str) -> io::Result<Option<&[u8]>> {
        let mut matches = self
            .headers
            .iter()
            .filter_map(|(key, value)| key.eq_ignore_ascii_case(name).then_some(value.as_slice()));
        let first = matches.next();
        if matches.next().is_some() {
            return Err(invalid());
        }
        Ok(first)
    }

    pub(super) fn values<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a [u8]> {
        self.headers.iter().filter_map(move |(key, value)| {
            key.eq_ignore_ascii_case(name).then_some(value.as_slice())
        })
    }
}

pub(super) fn read_head(reader: &mut impl BufRead, mut remaining: usize) -> io::Result<Head> {
    loop {
        let block = read_fields(reader, &mut remaining)?;
        let mut slots = vec![httparse::EMPTY_HEADER; HEADER_COUNT];
        let mut response = httparse::Response::new(&mut slots);
        if response.parse(&block) != Ok(httparse::Status::Complete(block.len())) {
            return Err(invalid());
        }
        let status = response
            .code
            .filter(|code| (100..=599).contains(code))
            .ok_or_else(invalid)?;
        if status == 101 {
            return Err(invalid());
        }
        if status >= 200 {
            let mut head = Head {
                status,
                framing: Framing::Unframed,
                headers: response
                    .headers
                    .iter()
                    .map(|field| (field.name.to_owned(), field.value.to_vec()))
                    .collect(),
            };
            head.framing = head.parse_framing()?;
            return Ok(head);
        }
        if response
            .headers
            .iter()
            .any(|field| framing_header(field.name))
        {
            return Err(invalid());
        }
    }
}

pub(super) fn read_trailers(reader: &mut impl BufRead) -> io::Result<()> {
    let mut remaining = ORIGIN_HEADER_LIMIT;
    let block = read_fields(reader, &mut remaining)?;
    let mut slots = vec![httparse::EMPTY_HEADER; HEADER_COUNT];
    match httparse::parse_headers(&block, &mut slots) {
        Ok(httparse::Status::Complete((count, headers)))
            if count == block.len() && !headers.iter().any(|field| framing_header(field.name)) =>
        {
            Ok(())
        }
        _ => Err(invalid()),
    }
}

fn framing_header(name: &str) -> bool {
    ["content-length", "transfer-encoding", "content-encoding"]
        .iter()
        .any(|field| name.eq_ignore_ascii_case(field))
}

fn read_fields(reader: &mut impl BufRead, remaining: &mut usize) -> io::Result<Vec<u8>> {
    let mut block = Vec::new();
    loop {
        let line = read_line(reader, *remaining)?;
        *remaining -= line.len();
        block.extend_from_slice(&line);
        if line.len() == 2 {
            return Ok(block);
        }
    }
}

pub(super) fn read_line(reader: &mut impl BufRead, limit: usize) -> io::Result<Vec<u8>> {
    let mut output = Vec::new();
    loop {
        let bytes = reader.fill_buf()?;
        if bytes.is_empty() {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        let newline = bytes.iter().position(|byte| *byte == b'\n');
        let count = newline.map_or(bytes.len(), |index| index + 1);
        if count > limit - output.len() {
            return Err(invalid());
        }
        output.extend_from_slice(&bytes[..count]);
        reader.consume(count);
        if newline.is_some() {
            let value = output.strip_suffix(b"\r\n").ok_or_else(invalid)?;
            if value.contains(&b'\r') {
                return Err(invalid());
            }
            return Ok(output);
        }
    }
}

pub(super) fn trim_ows(bytes: &[u8]) -> &[u8] {
    let start = bytes.iter().position(|byte| !matches!(*byte, b' ' | b'\t'));
    let end = bytes
        .iter()
        .rposition(|byte| !matches!(*byte, b' ' | b'\t'));
    match (start, end) {
        (Some(start), Some(end)) => &bytes[start..=end],
        _ => &[],
    }
}

pub(super) fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}
