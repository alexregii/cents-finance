//! Multipart framing for regular forms, attachments and streamed restores.
//! Only the consumer decides which fields to keep and where to store their bytes.
use crate::server::http::Request;
use backend_rust::attachments::UploadedAttachment;
use serde_json::{Map, Value};
use std::fs::File;
use std::io::{self, BufRead, BufReader, BufWriter, Read, Seek, Write};

pub(super) const MAX_ARCHIVE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

pub const MAX_MULTIPART_BODY_LIMIT: usize = MAX_ARCHIVE_BYTES as usize + 128 * 1024;

pub(super) const INVALID: &str = "El formulario multipart no es válido.";

pub(super) fn content_type(request: &Request) -> Option<&str> {
    super::http::request_header(request, "Content-Type").filter(|value| is_multipart(value))
}

fn is_multipart(content_type: &str) -> bool {
    content_type.split(';').next().is_some_and(|media_type| {
        media_type
            .trim()
            .eq_ignore_ascii_case("multipart/form-data")
    })
}

pub(super) fn boundary(content_type: &str) -> Option<String> {
    if !is_multipart(content_type) {
        return None;
    }
    let boundary = header_parameter(content_type, "boundary")?;
    if boundary.is_empty()
        || boundary.len() > 200
        || !boundary.bytes().all(|byte| matches!(byte, b' '..=b'~'))
        || boundary.ends_with(' ')
    {
        return None;
    }
    Some(format!("--{boundary}"))
}

fn header_parameter<'a>(header: &'a str, key: &str) -> Option<&'a str> {
    let (mut quoted, mut escaped) = (false, false);
    header
        .split(|character| {
            if escaped {
                escaped = false;
            } else if character == '\\' && quoted {
                escaped = true;
            } else if character == '"' {
                quoted = !quoted;
            } else if character == ';' && !quoted {
                return true;
            }
            false
        })
        .skip(1)
        .find_map(|parameter| {
            let (name, value) = parameter.split_once('=')?;
            let value = value.trim();
            name.trim().eq_ignore_ascii_case(key).then(|| {
                value
                    .strip_prefix('"')
                    .and_then(|value| value.strip_suffix('"'))
                    .unwrap_or(value)
            })
        })
}

type Form = (Map<String, Value>, Option<UploadedAttachment>);

pub(super) fn parse(
    body: &[u8],
    content_type: &str,
    file_field: Option<&str>,
) -> Result<Form, String> {
    let boundary = boundary(content_type).ok_or_else(|| INVALID.to_owned())?;
    read_form(body, &boundary, body.len(), FormKind::Buffered(file_field))
        .map_err(|_| INVALID.to_owned())
}

// Reject a declared oversized body before asking the transport for its first byte.
// read_parts checks the same limit for unknown lengths and chunked requests.
pub(super) fn upload_boundary(request: &Request, limit: usize) -> Option<String> {
    if request.body_length().is_some_and(|size| size > limit) {
        return None;
    }
    content_type(request).and_then(boundary)
}

pub(super) fn csv(request: &mut Request, limit: usize, preview: bool) -> Result<Form, String> {
    let boundary = upload_boundary(request, limit).ok_or_else(|| INVALID.to_owned())?;
    read_form(
        request.as_reader(),
        &boundary,
        limit,
        FormKind::Csv { preview },
    )
    .map_err(|_| INVALID.to_owned())
}

enum FormKind<'a> {
    Buffered(Option<&'a str>),
    Csv { preview: bool },
}

fn read_form(
    input: impl Read,
    boundary: &str,
    body_limit: usize,
    form: FormKind<'_>,
) -> io::Result<Form> {
    let mut fields = Map::new();
    let mut attachment = None;
    let mut repeated_csv_part = false;
    read_parts(input, boundary, body_limit, |part| {
        let headers = std::str::from_utf8(part.headers).map_err(|_| invalid())?;
        let header = |name| headers.lines().find_map(|line| header_value(line, name));
        let disposition = header("Content-Disposition").ok_or_else(invalid)?;
        let name = header_parameter(disposition, "name").ok_or_else(invalid)?;
        let Some(filename) = header_parameter(disposition, "filename") else {
            if matches!(form, FormKind::Csv { .. }) {
                if matches!(name, "layout" | "preview_id") {
                    let (bytes, end) = part.collect(2049)?;
                    if bytes.len() > 2048 || fields.contains_key(name) {
                        return Err(invalid());
                    }
                    let value = String::from_utf8(bytes).map_err(|_| invalid())?;
                    fields.insert(name.to_owned(), Value::String(value));
                    return Ok(end);
                }
                let (text, end) = part.csv_text()?;
                if matches!(name, "account" | "profile" | "template" | "confirmed") {
                    repeated_csv_part |= fields
                        .insert(name.to_owned(), Value::String(text))
                        .is_some();
                }
                return Ok(end);
            }
            let (bytes, end) = part.collect(body_limit)?;
            let value = String::from_utf8(bytes).map_err(|_| invalid())?;
            fields.insert(name.to_owned(), Value::String(value));
            return Ok(end);
        };
        let limit = match form {
            FormKind::Buffered(Some(field)) if field != name || filename.is_empty() => {
                return part.skip();
            }
            FormKind::Buffered(_) => body_limit,
            FormKind::Csv { .. } if name != "file" => return Err(invalid()),
            // One extra byte preserves the domain-specific size error. Drain
            // the rest so a later account, profile or replacement file wins.
            FormKind::Csv { .. } => {
                repeated_csv_part |= attachment.is_some();
                csv_import::MAX_UPLOAD_BYTES + 1
            }
        };
        let (bytes, end) = part.collect(limit)?;
        attachment = Some(UploadedAttachment {
            name: filename
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or(filename)
                .to_owned(),
            content_type: header("Content-Type")
                .unwrap_or("application/octet-stream")
                .to_owned(),
            bytes,
        });
        Ok(end)
    })?;
    // The manual upload contract keeps the last value. A preview or confirmed
    // template must identify exactly one file and an unambiguous destination,
    // even if the template fields appeared at the end of the form.
    if repeated_csv_part
        && (matches!(form, FormKind::Csv { preview: true })
            || fields.contains_key("layout")
            || fields.contains_key("preview_id")
            || fields.contains_key("template")
            || fields.contains_key("confirmed"))
    {
        return Err(invalid());
    }
    Ok((fields, attachment))
}

fn header_value<'a>(line: &'a str, name: &str) -> Option<&'a str> {
    let (key, value) = line.split_once(':')?;
    key.eq_ignore_ascii_case(name).then(|| value.trim())
}

pub(super) fn read_archive(
    input: impl Read,
    boundary: &str,
    upload: &mut File,
) -> io::Result<Option<u64>> {
    let mut received = false;
    let result = read_parts(input, boundary, MAX_MULTIPART_BODY_LIMIT, |part| {
        // Restoration ignores unrelated parts, even if they have non-UTF-8 headers.
        let disposition = part
            .headers
            .split(|&byte| byte == b'\n')
            .rev()
            .filter_map(|line| std::str::from_utf8(line).ok())
            .find_map(|line| header_value(line, "Content-Disposition"));
        if !disposition.is_some_and(|value| {
            value
                .split(';')
                .next()
                .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("form-data"))
                && header_parameter(value, "name") == Some("archive")
                && header_parameter(value, "filename").is_some_and(|name| !name.is_empty())
        }) {
            return part.skip();
        }
        received = true;
        upload.set_len(0)?;
        upload.rewind()?;
        let mut file = BufWriter::new(&mut *upload);
        let end = part.consume(|chunk| file.write_all(chunk))?;
        file.flush()?;
        Ok(end)
    });
    match result {
        Ok(()) if !received => Ok(None),
        Ok(()) => {
            let size = upload.metadata()?.len();
            Ok((1..=MAX_ARCHIVE_BYTES).contains(&size).then_some(size))
        }
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::InvalidData | io::ErrorKind::UnexpectedEof
            ) =>
        {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

#[derive(PartialEq)]
enum Delimiter {
    Next,
    Last,
}

struct Part<'a> {
    headers: &'a [u8],
    reader: &'a mut dyn BufRead,
    next: &'a [u8],
    end: &'a [u8],
}

// Storage is selected by the consumer. Framing and total limits apply even to skipped parts.
fn read_parts(
    input: impl Read,
    boundary: &str,
    limit: usize,
    mut receive: impl FnMut(Part<'_>) -> io::Result<Delimiter>,
) -> io::Result<()> {
    const MAX_HEADERS: u64 = 16 * 1024;
    let next = format!("{boundary}\r\n");
    let end = format!("{boundary}--");
    let mut reader = BufReader::new(input.take(limit as u64 + 1));
    let mut headers = Vec::new();
    let mut preamble = (&mut reader).take(MAX_HEADERS);
    loop {
        headers.clear();
        preamble.read_until(b'\n', &mut headers)?;
        if headers == next.as_bytes() {
            break;
        }
        if headers.strip_suffix(b"\r\n") == Some(end.as_bytes()) {
            return finish(reader);
        }
        if headers == end.as_bytes() {
            // take() can stop halfway through a longer line.
            return if reader.fill_buf()?.is_empty() {
                finish(reader)
            } else {
                Err(invalid())
            };
        }
        if !headers.ends_with(b"\r\n") {
            return Err(invalid());
        }
    }

    loop {
        headers.clear();
        let mut bounded = (&mut reader).take(MAX_HEADERS);
        loop {
            let n = bounded.read_until(b'\n', &mut headers)?;
            if n < 2 || !headers.ends_with(b"\r\n") {
                return Err(invalid());
            }
            if n == 2 {
                break;
            }
        }
        let delimiter = receive(Part {
            headers: &headers,
            reader: &mut reader,
            next: next.as_bytes(),
            end: end.as_bytes(),
        })?;
        if delimiter == Delimiter::Last {
            return finish(reader);
        }
    }
}

fn finish(mut reader: BufReader<io::Take<impl Read>>) -> io::Result<()> {
    io::copy(&mut reader, &mut io::sink())?;
    if reader.get_ref().limit() == 0 {
        Err(invalid())
    } else {
        Ok(())
    }
}

impl Part<'_> {
    fn skip(self) -> io::Result<Delimiter> {
        self.consume(|_| Ok(()))
    }

    // CSV metadata is either an integer ID or a short literal. Validate all text,
    // including discarded and superseded fields, without buffering their full
    // contents. One leading zero and 21 significant bytes suffice for i64::from_str.
    fn csv_text(self) -> io::Result<(String, Delimiter)> {
        let mut text = String::new();
        let mut pending = Vec::new();
        let end = self.consume(|chunk| {
            pending.extend_from_slice(chunk);
            let valid = match std::str::from_utf8(&pending) {
                Ok(value) => value,
                Err(error) if error.error_len().is_none() => {
                    std::str::from_utf8(&pending[..error.valid_up_to()]).map_err(|_| invalid())?
                }
                Err(_) => return Err(invalid()),
            };
            let mut rest = valid;
            if text.is_empty() && rest.starts_with(['+', '-']) {
                text.push(rest.as_bytes()[0] as char);
                rest = &rest[1..];
            }
            if matches!(text.as_str(), "" | "+" | "-") && rest.starts_with('0') {
                text.push('0');
            }
            if matches!(text.as_str(), "0" | "+0" | "-0") {
                rest = rest.trim_start_matches('0');
            }
            text.extend(rest.chars().take(22usize.saturating_sub(text.len())));
            pending.drain(..valid.len());
            Ok(())
        })?;
        if !pending.is_empty() {
            return Err(invalid());
        }
        Ok((text, end))
    }

    fn collect(self, limit: usize) -> io::Result<(Vec<u8>, Delimiter)> {
        let mut bytes = Vec::new();
        let end = self.consume(|chunk| {
            let remaining = limit - bytes.len();
            bytes.extend_from_slice(&chunk[..remaining.min(chunk.len())]);
            Ok(())
        })?;
        Ok((bytes, end))
    }

    fn consume(self, mut write: impl FnMut(&[u8]) -> io::Result<()>) -> io::Result<Delimiter> {
        let mut bytes = Vec::new();
        let mut pending = b"".as_slice();
        loop {
            bytes.clear();
            if (&mut *self.reader)
                .take(32 * 1024)
                .read_until(b'\n', &mut bytes)?
                == 0
            {
                return Err(invalid());
            }
            // A delimiter consumes the preceding CRLF. A matching prefix inside
            // binary content is data, including at the edge of a read buffer.
            if pending == b"\r\n" {
                if bytes == self.next {
                    return Ok(Delimiter::Next);
                }
                if bytes.strip_suffix(b"\r\n").unwrap_or(&bytes) == self.end {
                    return Ok(Delimiter::Last);
                }
            } else if pending == b"\r" && bytes == b"\n" {
                pending = b"\r\n";
                continue;
            }
            write(pending)?;
            pending = if bytes.ends_with(b"\r\n") {
                b"\r\n"
            } else if bytes.ends_with(b"\r") {
                b"\r"
            } else {
                b""
            };
            write(&bytes[..bytes.len() - pending.len()])?;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exhausting_the_preamble_limit_is_not_a_closing_marker() {
        let mut bad = vec![b'a'; 16 * 1024 - 7];
        bad.extend_from_slice(b"\r\n--b--extra\r\n--b\r\nContent-Disposition: form-data; name=x\r\n\r\n1\r\n--b--\r\n");
        assert!(parse(&bad, "multipart/form-data; boundary=b", None).is_err());
        let mut valid = vec![b'a'; 16 * 1024 - 7];
        valid.extend_from_slice(b"\r\n--b--");
        assert!(parse(&valid, "multipart/form-data; boundary=b", None).is_ok());
    }

    #[test]
    fn csv_preserves_the_final_id_and_rejects_malformed_text_even_in_ignored_fields() {
        let form = |mut body: Vec<u8>| {
            body.extend_from_slice(b"\r\n--b--\r\n");
            read_form(
                &body[..],
                "--b",
                body.len(),
                FormKind::Csv { preview: false },
            )
        };
        let mut body = b"--b\r\nContent-Disposition: form-data; name=extra\r\n\r\n".to_vec();
        body.extend(std::iter::repeat_n(b'a', 32 * 1024 - 1));
        body.extend_from_slice("ñ🌿".as_bytes());
        assert!(form(body.clone()).is_ok());
        let mut invalid = body.clone();
        invalid.extend_from_slice(b"\xc3");
        assert!(form(invalid).is_err());
        body.extend_from_slice(b"\xff");
        assert!(form(body).is_err());

        let mut ids = b"--b\r\nContent-Disposition: form-data; name=account\r\n\r\n".to_vec();
        ids.extend(std::iter::repeat_n(
            b'9',
            super::super::DEFAULT_BODY_LIMIT + 1,
        ));
        let (fields, _) = form(ids.clone()).unwrap();
        assert!(
            fields["account"]
                .as_str()
                .is_none_or(|v| v.parse::<i64>().is_err())
        );
        ids.extend_from_slice(b"\r\n--b\r\nContent-Disposition: form-data; name=account\r\n\r\n+");
        ids.extend(std::iter::repeat_n(
            b'0',
            super::super::DEFAULT_BODY_LIMIT + 1,
        ));
        ids.push(b'1');
        let (fields, _) = form(ids).unwrap();
        assert_eq!(fields["account"].as_str().unwrap().parse::<i64>(), Ok(1));
    }

    #[test]
    fn csv_drains_large_parts_and_keeps_only_the_data_needed_for_validation() {
        let header = b"--b\r\nContent-Disposition: form-data; name=file; filename=t.csv\r\n\r\n";
        let length = csv_import::MAX_UPLOAD_BYTES + 8 * 1024 * 1024;
        let tail = b"\r\n--b\r\nContent-Disposition: form-data; name=ignored\r\n\r\nx\r\n--b\r\nContent-Disposition: form-data; name=profile\r\n\r\n1\r\n--b--\r\n";
        let body = || {
            header
                .as_slice()
                .chain(io::repeat(b'a').take(length as u64))
                .chain(tail.as_slice())
        };
        let limit = header.len() + length + tail.len();
        let (fields, file) =
            read_form(body(), "--b", limit, FormKind::Csv { preview: false }).unwrap();
        assert_eq!(fields.len(), 1);
        assert_eq!(fields["profile"], "1");
        assert_eq!(file.unwrap().bytes.len(), csv_import::MAX_UPLOAD_BYTES + 1);
        assert!(read_form(body(), "--b", limit - 1, FormKind::Csv { preview: false }).is_err());
    }

    #[test]
    fn empty_multipart_and_malformed_parts_are_distinct() {
        let kind = "multipart/form-data; boundary=b";
        let (fields, file) = parse(b"--b--\r\n", kind, None).unwrap();
        assert!(fields.is_empty() && file.is_none());
        for body in [
            b"--b\r\nContent-Disposition: form-data; name=key\r\n\r\nvalue".as_slice(),
            b"--b\r\nContent-Disposition: form-data; name=key\r\n\r\n\xff\r\n--b--\r\n",
            b"--b\r\nContent-Disposition: form-data; name=key\r\n\r\nx\r\n--b-",
            b"--b\r\nContent-Disposition: form-data; name=key\r\nx\r\n--b--\r\n",
        ] {
            assert!(parse(body, kind, None).is_err());
        }
        let mut file = tempfile::tempfile().unwrap();
        file.write_all(b"old").unwrap();
        let unrelated =
            b"--b\r\nContent-Disposition: form-data; name=key\r\n\r\nvalue\r\n--b--\r\n";
        assert_eq!(
            read_archive(unrelated.as_slice(), "--b", &mut file).unwrap(),
            None
        );
    }

    #[test]
    fn only_a_complete_boundary_line_ends_an_attachment() {
        let mut data = vec![b'a'; 32 * 1024 - 1];
        data.extend_from_slice(b"\r\n--b--not-a-delimiter\r\n\xff\0\r\n--b-extra\r\n\r\n");
        let mut body = b"preamble\r\n--b\r\nContent-Disposition: form-data; name=file; filename=\"part.dat\"\r\nContent-Type: application/octet-stream\r\n\r\n".to_vec();
        body.extend_from_slice(&data);
        body.extend_from_slice(
            b"\r\n--b\r\nContent-Disposition: form-data; name=notes\r\n\r\nok\r\n--b--\r\n",
        );
        let (fields, file) = parse(&body, "multipart/form-data; boundary=b", None).unwrap();
        let bytes = file.unwrap().bytes;
        assert_eq!(bytes.len(), data.len());
        assert_eq!(bytes, data);
        assert_eq!(fields["notes"], "ok");
    }

    #[test]
    fn empty_and_repeated_parts_keep_the_last_field_and_the_intended_filename() {
        let body = concat!(
            "--b\r\nContent-Disposition: form-data; name=id\r\n\r\n2\r\n",
            "--b\r\nContent-Disposition: form-data; name=id\r\n\r\n3\r\n",
            "--b\r\nContent-Disposition: form-data; name=notes\r\n\r\n\r\n",
            "--b\r\nContent-Disposition: form-data; name=file; filename=\"C:\\docs\\a;b.pdf\"\r\n\r\npdf\r\n",
            "--b\r\ncontent-disposition: form-data; name=other; filename=\"more.bin\"\r\ncontent-type: custom/other\r\n\r\nmore\r\n",
            "--b\r\ncontent-disposition: form-data; name=file; filename=\"\"\r\n\r\n\r\n--b--"
        ).as_bytes();
        let kind = "multipart/form-data; boundary=b";
        let (fields, file) = parse(body, kind, Some("file")).unwrap();
        assert_eq!(fields["id"], "3");
        assert_eq!(fields["notes"], "");
        let file = file.unwrap();
        assert_eq!(file.name, "a;b.pdf");
        assert_eq!(file.bytes, b"pdf");
        let last = parse(body, kind, None).unwrap().1.unwrap();
        assert_eq!(last.name, "");
        assert!(last.bytes.is_empty());
        assert!(parse(&body[..body.len() - 3], kind, None).is_err());
    }

    #[test]
    fn quoted_boundary_and_filename_keep_semicolons_and_binary_data() {
        let body = b"--one;two\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a;b.bin\"\r\n\r\n\xff\x00\r\n--one;two--\r\n";
        let (_, attachment) = parse(
            body,
            r#"multipart/form-data; boundary="one;two""#,
            Some("file"),
        )
        .unwrap();
        let file = attachment.unwrap();
        assert_eq!(file.name, "a;b.bin");
        assert_eq!(file.bytes, [255, 0]);
        assert!(parse(body, "multipart/form-data", None).is_err());
    }
}
