//! Local black-box adapter used by the synthetic Django differential test only.
use backend_rust_admin::{
    Identity, ListQuery, model_index, model_list, success_message, tag_add_form, tag_create,
    tag_delete, tag_delete_form, tag_update, view,
};
use std::{env, process};

fn optional<T: std::str::FromStr>(value: &str) -> Result<Option<T>, T::Err> {
    if value == "-" {
        Ok(None)
    } else {
        value.parse().map(Some)
    }
}

fn optional_bool(value: &str) -> Result<Option<bool>, &'static str> {
    match value {
        "-" => Ok(None),
        "0" => Ok(Some(false)),
        "1" => Ok(Some(true)),
        _ => Err("boolean filters must be 0, 1, or -"),
    }
}

fn run(args: &[String]) -> Result<String, Box<dyn std::error::Error>> {
    let [database, operation, user_id, csrf, rest @ ..] = args else {
        return Err("usage: admin_probe DB OP USER_ID CSRF [ARGS...]".into());
    };
    let mut conn = cents_storage::open(database)?;
    let identity = Identity {
        user_id: user_id.parse()?,
        csrf_token: csrf.clone(),
    };
    let output = match operation.as_str() {
        "index" => model_index(&conn, &identity)?,
        "list" => {
            let [
                app,
                model,
                search,
                kind,
                year,
                month,
                day,
                active,
                account,
                archived,
                source,
            ] = rest
            else {
                return Err("list expects app model search kind year month day active account archived source".into());
            };
            let query = ListQuery {
                search: optional(search)?,
                kind: optional(kind)?,
                year: optional(year)?,
                month: optional(month)?,
                day: optional(day)?,
                active: optional_bool(active)?,
                account_id: optional(account)?,
                archived: optional_bool(archived)?,
                source: optional(source)?,
                ..Default::default()
            };
            model_list(&conn, &identity, app, model, &query)?
        }
        "view" => {
            let [app, model, object_id] = rest else {
                return Err("view expects app model id".into());
            };
            view(&conn, &identity, app, model, object_id.parse()?)?
        }
        "add_form" => tag_add_form(&conn, &identity)?,
        "delete_form" => {
            let [object_id] = rest else {
                return Err("delete_form expects id".into());
            };
            tag_delete_form(&conn, &identity, object_id.parse()?)?
        }
        "create" => {
            let [name] = rest else {
                return Err("create expects name".into());
            };
            format!("{}", tag_create(&mut conn, &identity, name)?)
        }
        "update" => {
            let [object_id, name] = rest else {
                return Err("update expects id name".into());
            };
            tag_update(&mut conn, &identity, object_id.parse()?, name)?;
            String::new()
        }
        "delete" => {
            let [object_id] = rest else {
                return Err("delete expects id".into());
            };
            tag_delete(&mut conn, &identity, object_id.parse()?)?
        }
        "message" => {
            let [action, name] = rest else {
                return Err("message expects action name".into());
            };
            success_message(action, name)
        }
        _ => return Err(format!("unknown operation: {operation}").into()),
    };
    Ok(output)
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    match run(&args) {
        Ok(output) => print!("{output}"),
        Err(error) => {
            eprintln!("{error}");
            process::exit(2);
        }
    }
}
