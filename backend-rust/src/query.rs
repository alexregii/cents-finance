//! One result per nonempty pair. Each endpoint decides whether a malformed
//! pair invalidates the request (transactions) or is skipped (statistics).

use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};

const ENCODE_COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'.')
    .remove(b'-')
    .remove(b'_')
    .remove(b'~');

/// RFC 3986 component encoding for filenames and form values.
pub fn quote(value: &str) -> String {
    utf8_percent_encode(value, ENCODE_COMPONENT).to_string()
}

/// Python quote_plus encodes '*' and leaves '~' intact, unlike form_urlencoded.
pub fn quote_plus(value: &str) -> String {
    quote(value).replace("%20", "+")
}

pub fn quote_next(value: &str) -> String {
    const NEXT: &AsciiSet = &ENCODE_COMPONENT.remove(b'/');
    utf8_percent_encode(value, NEXT).to_string()
}

pub(crate) fn pairs(query: &str) -> impl Iterator<Item = Option<(String, String)>> {
    query
        .strip_prefix('?')
        .unwrap_or(query)
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            // Strict API queries require two hex digits. The historical form
            // decoder also accepts a leading + in a two-byte percent escape.
            if pair.contains("%+") {
                return None;
            }
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            Some((form_decode(key)?, form_decode(value)?))
        })
}

/// Form decoding rejects broken escapes and invalid UTF-8 rather than inserting
/// replacement characters in identifiers or submitted fields.
pub fn form_decode(value: &str) -> Option<String> {
    let mut decoded = Vec::with_capacity(value.len());
    let mut bytes = value.bytes();
    while let Some(byte) = bytes.next() {
        decoded.push(match byte {
            b'+' => b' ',
            b'%' => {
                let digits = [bytes.next()?, bytes.next()?];
                u8::from_str_radix(std::str::from_utf8(&digits).ok()?, 16).ok()?
            }
            other => other,
        });
    }
    String::from_utf8(decoded).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_and_admin_return_urls_preserve_different_space_and_slash_rules() {
        let raw = "café con leche/*~. +%20&?";
        assert_eq!(
            quote_plus(raw),
            "caf%C3%A9+con+leche%2F%2A~.+%2B%2520%26%3F"
        );
        assert_eq!(
            quote_next(raw),
            "caf%C3%A9%20con%20leche/%2A~.%20%2B%2520%26%3F"
        );
    }

    #[test]
    fn strict_queries_and_forms_share_utf8_but_keep_their_escape_rules() {
        for value in ["%", "%0", "%g0", "%ff", "%C3", "%€"] {
            assert_eq!(form_decode(value), None);
        }
        assert_eq!(form_decode("Caf%C3%A9+%2B").as_deref(), Some("Café +"));
        assert_eq!(form_decode("%+f").as_deref(), Some("\x0f"));
        assert_eq!(pairs("a=%+f").next(), Some(None));
        assert_eq!(
            pairs("?a=%25+&b").flatten().collect::<Vec<_>>(),
            [
                ("a".to_owned(), "% ".to_owned()),
                ("b".to_owned(), String::new())
            ]
        );
    }
}
