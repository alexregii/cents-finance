fn main() {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    let code = backend_rust::audit_finances::run(
        &args,
        &mut std::io::stdout().lock(),
        &mut std::io::stderr().lock(),
    );
    if code != 0 {
        std::process::exit(code);
    }
}
