use csv_import::{ImportError, MAX_UPLOAD_BYTES, preview_csv};

fn rejects(content: &[u8], reason: &str, row: Option<usize>) {
    let error = preview_csv("sample.CSV", content).unwrap_err();
    let ImportError::Csv(issue) = error else {
        panic!("{error}")
    };
    assert_eq!((issue.reason, issue.row), (reason, row), "{issue:?}");
    assert!(!issue.message.contains("private"));
}

#[test]
fn reordered_headers_bom_quotes_and_ambiguity_after_the_sample() {
    let csv = concat!(
        "\u{feff}Moneda; Notas ;IMPORTE; Concepto ;Fecha;Fees\r\n",
        "€;;-1.234,56;\"Café; \"\"aquí\"\"\r\ny allí\";29/02/2024;1,00\r\n",
        "\r\nEUR;;+0,01;Abono;31/12/2025;0\r\n",
        "EUR;;999.999.999.999,99;Sueldo;17/01/2026;\r\n",
        "EUR;;-999.999.999.999,99;Otro;03/02/2026;\r\n",
    );
    let preview = preview_csv("sample.CSV", csv.as_bytes()).unwrap();
    assert_eq!(preview.template, "es-v1");
    assert!(preview.ambiguous_dates && preview.fees && preview.currency_column);
    assert!(!preview.split_amounts);
    assert_eq!((preview.row_count, preview.rows.len()), (4, 3));
    assert_eq!(preview.rows[0].date, "2024-02-29");
    assert_eq!(preview.rows[0].description, "Café; \"aquí\"\r\ny allí");
    assert_eq!(preview.rows[1].row, 3);
    assert_eq!(preview.rows[0].amount_cents, -123456);
    assert_eq!(preview.rows[1].amount_cents, 1);
    assert_eq!(preview.rows[2].amount_cents, 99_999_999_999_999);
}

#[test]
fn incomplete_competing_and_ambiguous_headers_are_never_guessed() {
    for headers in [
        "date;description;amount",
        "Fecha,Concepto,Importe",
        "Fecha;Concepto;Importe; importe ",
        "Fecha;Concepto;Importe;",
        "Fecha;Concepto;Cargo",
        "Fecha;Concepto;Abono",
        "Fecha;Concepto;Importe;Cargo;Abono",
        "Date;Libellé;Montant;Crédit",
        "Date;Libellé;Débit;Crédit;Betrag",
        "Buchungstag;Verwendungszweck;Betrag;Date;Libellé;Montant",
        "Fecha;Concepto;Importe;Moneda;Currency",
        "Fecha;Concepto;Importe;Comisión;Frais",
    ] {
        rejects(format!("{headers}\nprivate\n").as_bytes(), "headers", None);
    }
}

#[test]
fn split_amounts_require_one_positive_side() {
    let header = "Crédit;Date;Débit;Libellé\n";
    let csv = format!("{header}0;17/03/2026;1 000,03;A\n12,34;18/03/2026;0,00;B");
    let preview = preview_csv("sample.csv", csv.as_bytes()).unwrap();
    assert!(preview.split_amounts);
    assert!(!preview.ambiguous_dates && !preview.fees && !preview.currency_column);
    assert_eq!(preview.rows[0].amount_cents, -100003);
    assert_eq!(preview.rows[1].amount_cents, 1234);
    for (credit, debit) in [
        ("", ""),
        ("0", "0,00"),
        ("3", "2"),
        ("-1", ""),
        ("0", "-1"),
        ("1", "-1"),
    ] {
        let csv = format!("{header}{credit};18/03/2026;{debit};private");
        rejects(csv.as_bytes(), "split", Some(2));
    }
}

#[test]
fn templates_never_treat_a_thousands_group_as_a_decimal_fraction() {
    for amount in ["-1.230", "1.000", "1,000", "1.2300", "1.234,560"] {
        let csv = format!("Fecha;Concepto;Importe\n31/12/2025;private;{amount}");
        rejects(csv.as_bytes(), "amount", Some(2));
    }
    let csv = b"Fecha;Concepto;Cargo;Abono\n31/12/2025;private;1.230;";
    rejects(csv, "amount", Some(2));
}

#[test]
fn french_grouping_and_decomposed_accents_have_the_same_meaning() {
    let csv = "Date;Libelle\u{301};De\u{301}bit;Cre\u{301}dit;Devise;Gebu\u{308}hr\n31/12/2025;A;1\u{202f}234,56;;EUR;1";
    let preview = preview_csv("sample.csv", csv.as_bytes()).unwrap();
    assert_eq!(preview.template, "fr-v1");
    assert!(preview.fees && preview.split_amounts);
    assert_eq!(preview.rows[0].amount_cents, -123456);
    let repeated = "Fecha;Concepto;Importe;Comisio\u{301}n;Comisión\n31/12/2025;private;1;;";
    rejects(repeated.as_bytes(), "headers", None);
}

#[test]
fn currency_headers_are_checked_with_both_spellings_of_the_umlaut() {
    let csv = "Buchungstag;Verwendungszweck;Betrag;WA\u{308}HRUNG\n31.12.2025;private;10;USD";
    rejects(csv.as_bytes(), "currency", Some(2));
    let repeated =
        "Buchungstag;Verwendungszweck;Betrag;Wa\u{308}hrung;Währung\n31.12.2025;private;10;USD;EUR";
    rejects(repeated.as_bytes(), "headers", None);
}

#[test]
fn strict_calendar_and_cents_reject_invalid_or_out_of_range_values() {
    for date in [
        "29.02.2025",
        "00.03.2026",
        "29.13.2026",
        "04/03/2026",
        "2026-03-04",
        "4.3.2026",
        "04.03.26",
        "04.03.0000",
        "private",
    ] {
        let csv = format!("Buchungstag;Verwendungszweck;Betrag\n{date};A;5");
        rejects(csv.as_bytes(), "date", Some(2));
    }
    for amount in [
        "0,00",
        "-0",
        "1,001",
        "1.000.000.000.000,00",
        "12,34,5",
        "private",
        "",
    ] {
        let csv = format!("Date;Libellé;Montant\n30/03/2026;A;{amount}");
        rejects(csv.as_bytes(), "amount", Some(2));
    }
}

#[test]
fn malformed_quotes_and_large_fields_keep_record_numbers_after_multiline_text() {
    let valid = "Fecha;Concepto;Importe\r\n\r\n20/01/2026;\"A\r\nB\";-1\r\n";
    for tail in [
        "21/01/2026;\"private",
        "21/01/2026;\"A\"private;1",
        "21/01/2026;private;1;x",
    ] {
        rejects(format!("{valid}{tail}").as_bytes(), "malformed", Some(3));
    }
    let long = format!("{valid}21/01/2026;{};1", "ñ".repeat(131_073));
    rejects(long.as_bytes(), "malformed", Some(3));
}

#[test]
fn byte_limit_allows_exactly_five_mib() {
    let mut csv = "Fecha;Concepto;Importe;Notas\n".to_string();
    while csv.len() < MAX_UPLOAD_BYTES {
        csv.push_str("20/01/2026;A;1;");
        csv.extend(std::iter::repeat_n(
            'x',
            131_072.min(MAX_UPLOAD_BYTES - csv.len()),
        ));
        if csv.len() < MAX_UPLOAD_BYTES {
            csv.push('\n');
        }
    }
    assert_eq!(csv.len(), MAX_UPLOAD_BYTES);
    assert!(preview_csv("sample.csv", csv.as_bytes()).is_ok());
    csv.push('\n');
    rejects(csv.as_bytes(), "size", None);
}
