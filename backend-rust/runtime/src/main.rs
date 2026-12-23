use std::{
    env,
    io::{BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    process::ExitCode,
    time::Duration,
};

const TIMEOUT: Duration = Duration::from_secs(3);

fn probe(address: SocketAddr) -> std::io::Result<bool> {
    let mut stream = TcpStream::connect_timeout(&address, TIMEOUT)?;
    stream.set_read_timeout(Some(TIMEOUT))?;
    stream.set_write_timeout(Some(TIMEOUT))?;
    write!(
        stream,
        "GET /health/ HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n"
    )?;
    let mut line = String::new();
    BufReader::new(stream).take(256).read_line(&mut line)?;
    if !line.ends_with('\n') {
        return Ok(false);
    }
    let mut fields = line.split_ascii_whitespace();
    let version = fields.next().unwrap_or_default();
    let status = fields.next().and_then(|value| value.parse::<u16>().ok());
    Ok(matches!(version, "HTTP/1.0" | "HTTP/1.1") && matches!(status, Some(200..=299)))
}

fn main() -> ExitCode {
    let args: Vec<_> = env::args().skip(1).collect();
    let port = match args.as_slice() {
        [] => env::var("PORT").unwrap_or_else(|_| "8000".into()),
        [flag] if matches!(flag.as_str(), "--help" | "-h") => {
            println!("Uso: backend-rust-health [--port PUERTO]");
            return ExitCode::SUCCESS;
        }
        [flag, port] if flag == "--port" => port.clone(),
        _ => {
            eprintln!("Uso: backend-rust-health [--port PUERTO]");
            return ExitCode::FAILURE;
        }
    };
    let Ok(port) = port.parse::<u16>() else {
        eprintln!("Puerto de salud no válido.");
        return ExitCode::FAILURE;
    };
    match probe(SocketAddr::from((Ipv4Addr::LOCALHOST, port))) {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => {
            eprintln!("La comprobación HTTP de /health/ falló.");
            ExitCode::FAILURE
        }
        Err(error) => {
            eprintln!("No se pudo consultar /health/: {error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{net::TcpListener, thread};

    #[test]
    fn probes_health_on_loopback_and_rejects_unsuccessful_responses() {
        for (status, success) in [("200 OK", true), ("503 Unavailable", false)] {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            let address = listener.local_addr().unwrap();
            let responder = thread::spawn(move || {
                let (mut client, _) = listener.accept().unwrap();
                // A formatted write can send headers in several TCP segments.
                client.set_read_timeout(Some(TIMEOUT)).unwrap();
                let expected = format!(
                    "GET /health/ HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n"
                );
                let mut request = vec![0; expected.len()];
                client.read_exact(&mut request).unwrap();
                assert_eq!(request, expected.as_bytes());
                write!(client, "HTTP/1.1 {status}\r\nContent-Length: 0\r\n\r\n").unwrap();
            });
            assert_eq!(probe(address).unwrap(), success);
            responder.join().unwrap();
        }
    }
}
