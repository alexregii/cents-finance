fn main() {
    if let Err(error) = reset_finance_rust::run(std::env::args_os().skip(1)) {
        eprintln!("CommandError: {error}");
        std::process::exit(1);
    }
}
