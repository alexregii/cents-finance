use csv_import::{load_profile, parse_csv_upload};
use std::{env, fs, process};

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args_os().collect();
    if args.len() != 6 {
        return Err("usage: csv-import DB_PATH ACCOUNT_ID PROFILE_ID FILENAME CSV_PATH".into());
    }
    let account_id = args[2].to_string_lossy().parse::<i64>()?;
    let profile_id = args[3].to_string_lossy().parse::<i64>()?;
    let filename = args[4].to_string_lossy();
    let content = fs::read(&args[5])?;
    let mut conn = cents_storage::open(&args[1])?;
    let profile = load_profile(&conn, profile_id)?;
    let batch = parse_csv_upload(&mut conn, account_id, &profile, &filename, &content)?;
    println!("{}", batch.id);
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        process::exit(1);
    }
}
