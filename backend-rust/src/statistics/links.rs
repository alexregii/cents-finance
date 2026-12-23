use serde_json::{Value, json};

fn encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}
fn query(filters: &[(&str, String)]) -> String {
    let mut fields = vec![("tab".to_string(), "transactions".to_string())];
    fields.extend(filters.iter().map(|(k, v)| (k.to_string(), v.clone())));
    format!(
        "/?{}",
        fields
            .iter()
            .map(|(k, v)| format!("{}={}", encode(k), encode(v)))
            .collect::<Vec<_>>()
            .join("&")
    )
}
fn movement_url(from: &str, to: &str, basis: &str, extra: &[(&str, String)]) -> String {
    let analytics = match basis {
        "analytics" => "included",
        "excluded" => "excluded",
        _ => "all",
    };
    let mut filters = vec![
        ("date_from", from.to_string()),
        ("date_to", to.to_string()),
        ("analytics", analytics.to_string()),
    ];
    filters.extend(extra.iter().map(|(k, v)| (*k, v.clone())));
    query(&filters)
}
fn family_filter(id: &Value) -> (&'static str, String) {
    (
        "category_family",
        id.as_i64()
            .map(|v| v.to_string())
            .unwrap_or_else(|| "uncategorized".into()),
    )
}
fn family_extra(id: &Value) -> Vec<(&'static str, String)> {
    vec![
        family_filter(id),
        ("statistics_attribution", "purchase".into()),
    ]
}

pub(super) fn add_statistics_links(payload: &mut Value) {
    let from = payload["scope"]["date_from"]
        .as_str()
        .unwrap_or("")
        .to_string();
    let to = payload["scope"]["date_to"]
        .as_str()
        .unwrap_or("")
        .to_string();
    let basis = payload["scope"]["basis"]
        .as_str()
        .unwrap_or("analytics")
        .to_string();
    if payload.get("daily_series").is_some() {
        add_month_links(payload, &from, &to, &basis);
        return;
    }
    let comparison_from = payload["comparison"]["scope"]["date_from"]
        .as_str()
        .unwrap_or("")
        .to_string();
    let comparison_to = payload["comparison"]["scope"]["date_to"]
        .as_str()
        .unwrap_or("")
        .to_string();
    for key in ["category_drivers", "category_variations"] {
        let Some(items) = payload["comparison"][key].as_array_mut() else {
            continue;
        };
        for item in items {
            let extra = family_extra(&item["family_id"]);
            item["current_movements_url"] = json!(movement_url(&from, &to, &basis, &extra));
            item["previous_movements_url"] = json!(movement_url(
                &comparison_from,
                &comparison_to,
                &basis,
                &extra
            ));
        }
    }
    if let Some(items) = payload["monthly_series"].as_array_mut() {
        for item in items {
            let month = item["month"].as_str().unwrap_or("");
            let (year, month_number) = month.split_once('-').unwrap_or(("0", "0"));
            let month_number = month_number
                .parse::<u8>()
                .map(|month| month.to_string())
                .unwrap_or_else(|_| "0".into());
            item["detail_url"] = json!(format!(
                "/api/statistics/{year}/{month_number}/?basis={}&date_from={}&date_to={}",
                encode(&basis),
                encode(&from),
                encode(&to)
            ));
            item["movements_url"] = json!(movement_url(
                item["date_from"].as_str().unwrap_or(""),
                item["date_to"].as_str().unwrap_or(""),
                &basis,
                &[("statistics_attribution", "report".into())]
            ));
        }
    }
    if let Some(families) = payload["categories"].as_array_mut() {
        for family in families {
            let extra = family_extra(&family["family_id"]);
            family["movements_url"] = json!(movement_url(&from, &to, &basis, &extra));
            if let Some(subs) = family["subcategories"].as_array_mut() {
                for sub in subs {
                    let mut extra = vec![("statistics_attribution", "purchase".into())];
                    if sub["category_id"].is_null() {
                        extra.push(("category_family", "uncategorized".into()))
                    } else {
                        extra.push(("category", sub["category_id"].to_string()))
                    };
                    sub["movements_url"] = json!(movement_url(&from, &to, &basis, &extra));
                }
            }
        }
    }
    if let Some(families) = payload
        .get_mut("income_categories")
        .and_then(Value::as_array_mut)
    {
        for family in families {
            let extra = [
                ("kind", "income".into()),
                family_filter(&family["family_id"]),
                ("statistics_attribution", "income".into()),
            ];
            family["movements_url"] = json!(movement_url(&from, &to, &basis, &extra));
        }
        payload["movements_url"] = json!(movement_url(
            &from,
            &to,
            &basis,
            &[("statistics_attribution", "report".into())]
        ));
    }
    for key in ["merchants", "recurring"] {
        if let Some(items) = payload["analysis"][key].as_array_mut() {
            for item in items {
                let extra = [
                    (
                        "description",
                        item["description"].as_str().unwrap_or("").to_string(),
                    ),
                    ("statistics_attribution", "purchase".into()),
                ];
                item["movements_url"] = json!(movement_url(&from, &to, &basis, &extra));
            }
        }
    }
    let month_ranges = payload["monthly_series"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    if let Some(rows) = payload["analysis"]["category_matrix"]["rows"].as_array_mut() {
        for row in rows {
            let extra = family_extra(&row["family_id"]);
            if let Some(values) = row["values"].as_array_mut() {
                for value in values {
                    let month = value["month"].as_str().unwrap_or("");
                    if let Some(scope) = month_ranges.iter().find(|item| item["month"] == month) {
                        value["movements_url"] = json!(movement_url(
                            scope["date_from"].as_str().unwrap_or(""),
                            scope["date_to"].as_str().unwrap_or(""),
                            &basis,
                            &extra
                        ));
                    }
                }
            }
        }
    }
    if !payload["data_quality"]["uncategorized"].is_null() {
        payload["data_quality"]["uncategorized"]["movements_url"] = json!(movement_url(
            &from,
            &to,
            &basis,
            &[
                ("category_family", "uncategorized".into()),
                ("statistics_attribution", "purchase".into())
            ]
        ));
    }
    if let Some(items) = payload["money_map"]["links"].as_array_mut() {
        for item in items {
            let families = item["category_families"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            if families.len() > 1 {
                let family_values = families
                    .iter()
                    .map(|id| {
                        id.as_i64()
                            .map(|v| v.to_string())
                            .unwrap_or_else(|| "uncategorized".into())
                    })
                    .collect::<Vec<_>>()
                    .join(",");
                item["movements_url"] = json!(movement_url(
                    &from,
                    &to,
                    &basis,
                    &[("category_family", family_values)]
                ));
            } else if let Some(id) = families.first() {
                let extra = family_extra(id);
                item["movements_url"] = json!(movement_url(&from, &to, &basis, &extra));
            }
        }
    }
}

fn add_month_links(payload: &mut Value, from: &str, to: &str, basis: &str) {
    if let Some(families) = payload.get_mut("categories").and_then(Value::as_array_mut) {
        for family in families {
            let extra = family_extra(&family["family_id"]);
            family["movements_url"] = json!(movement_url(from, to, basis, &extra));
            if let Some(subcategories) = family
                .get_mut("subcategories")
                .and_then(Value::as_array_mut)
            {
                for subcategory in subcategories {
                    let mut extra = vec![("statistics_attribution", "purchase".into())];
                    if subcategory["category_id"].is_null() {
                        extra.push(("category_family", "uncategorized".into()));
                    } else {
                        extra.push(("category", subcategory["category_id"].to_string()));
                    }
                    subcategory["movements_url"] = json!(movement_url(from, to, basis, &extra));
                }
            }
        }
    }
    if let Some(points) = payload
        .get_mut("insights")
        .and_then(|insights| insights.get_mut("rhythm"))
        .and_then(|rhythm| rhythm.get_mut("points"))
        .and_then(Value::as_array_mut)
    {
        for point in points {
            let date = point["date"].as_str().unwrap_or("");
            point["movements_url"] = json!(movement_url(
                date,
                date,
                basis,
                &[("statistics_attribution", "report".into())]
            ));
        }
    }
    if let Some(items) = payload
        .get_mut("insights")
        .and_then(|insights| insights.get_mut("spikes"))
        .and_then(|spikes| spikes.get_mut("items"))
        .and_then(Value::as_array_mut)
    {
        for item in items {
            let extra = family_extra(&item["family_id"]);
            item["movements_url"] = json!(movement_url(from, to, basis, &extra));
        }
    }
    payload["movements_url"] = json!(movement_url(
        from,
        to,
        basis,
        &[("statistics_attribution", "report".into())]
    ));
}
