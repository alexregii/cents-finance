#[path = "../server/mod.rs"]
mod server;

use std::{env, path::PathBuf};

fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut args = env::args().skip(1).peekable();
    if args
        .peek()
        .is_some_and(|argument| argument == "restore_csv_pilot")
    {
        args.next();
        let archive = PathBuf::from(args.next().ok_or("Uso: restore_csv_pilot ARCHIVE")?);
        if args.next().is_some() {
            return Err("Uso: restore_csv_pilot ARCHIVE".into());
        }
        return server::restore_csv_pilot(&archive);
    }
    if let Some(action) = args
        .peek()
        .and_then(|argument| server::operator_cli::Command::from_arg(argument))
    {
        args.next();
        return server::operator_cli::run(action, args);
    }
    let (mut host, mut port, mut database) = ("127.0.0.1".to_owned(), 8000u16, None);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--host" => host = args.next().ok_or("--host needs a value")?,
            "--port" => port = args.next().ok_or("--port needs a value")?.parse()?,
            "--database" => {
                database = Some(PathBuf::from(
                    args.next().ok_or("--database needs a value")?,
                ))
            }
            _ => return Err(format!("unknown argument: {arg}").into()),
        }
    }
    let database = database.ok_or("--database is required")?;
    if env::var("DJANGO_SECRET_KEY").unwrap_or_default().is_empty() {
        return Err("DJANGO_SECRET_KEY is required".into());
    }
    server::serve(&host, port, database)
}
