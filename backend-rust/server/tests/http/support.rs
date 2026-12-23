//! Run the real binary on a kernel-assigned port and keep the original HTTP bytes.
use serde_json::Value;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpStream},
    path::Path,
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::Duration,
};

struct Process(Child);

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

pub struct Server {
    _process: Process,
    address: SocketAddr,
}

pub fn command(database: &Path, debug: &str, secret: &str) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_backend-rust-server"));
    command
        .args(["--host", "127.0.0.1", "--port", "0", "--database"])
        .arg(database)
        .env_remove("CENTS_STANDALONE")
        .env("DJANGO_DEBUG", debug)
        .env("DJANGO_SECRET_KEY", secret)
        .env("DJANGO_ALLOWED_HOSTS", "127.0.0.1,localhost")
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    command
}

impl Server {
    pub fn launch(command: &mut Command, seconds: u64) -> Self {
        let mut process = Process(command.spawn().unwrap());
        let stdout = process.0.stdout.take().unwrap();
        let (sender, receiver) = mpsc::channel();
        thread::spawn(move || {
            let _ = sender.send(BufReader::new(stdout).lines().next());
        });
        let line = receiver
            .recv_timeout(Duration::from_secs(seconds))
            .expect("server startup timed out")
            .expect("server exited before binding")
            .unwrap();
        let address: SocketAddr = line.parse().expect("expected bound HTTP address");
        assert!(address.ip().is_loopback() && address.port() != 0);
        Self {
            _process: process,
            address,
        }
    }

    pub fn exchange(
        &self,
        method: &str,
        path: &str,
        content_type: Option<&str>,
        body: &[u8],
        cookie: Option<&str>,
        csrf: Option<&str>,
    ) -> Response {
        let mut request = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Length: {}\r\n",
            body.len()
        );
        for (name, value) in [
            ("Content-Type", content_type),
            ("Cookie", cookie),
            ("X-CSRFToken", csrf),
        ] {
            if let Some(value) = value {
                request.push_str(&format!("{name}: {value}\r\n"));
            }
        }
        request.push_str("\r\n");
        self.send_http(&request, |stream| stream.write_all(body).unwrap())
    }

    pub fn send_http(&self, headers: &str, write_body: impl FnOnce(&mut TcpStream)) -> Response {
        let mut stream = TcpStream::connect(self.address).unwrap();
        stream.write_all(headers.as_bytes()).unwrap();
        write_body(&mut stream);
        let mut bytes = Vec::new();
        stream.read_to_end(&mut bytes).unwrap();
        let split = bytes
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .expect("HTTP response headers");
        let headers = std::str::from_utf8(&bytes[..split])
            .expect("UTF-8 HTTP headers")
            .to_owned();
        let status = headers
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        Response {
            status,
            headers,
            body: bytes.split_off(split + 4),
        }
    }
}

pub struct Response {
    pub status: u16,
    pub headers: String,
    pub body: Vec<u8>,
}

impl Response {
    pub fn values<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a str> {
        self.headers
            .lines()
            .skip(1)
            .filter_map(|line| line.split_once(':'))
            .filter(move |(key, _)| key.trim().eq_ignore_ascii_case(name))
            .map(|(_, value)| value.trim())
    }

    pub fn header<'a>(&'a self, name: &'a str) -> Option<&'a str> {
        self.values(name).next()
    }

    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }

    pub fn cookie(&self, name: &str) -> String {
        self.values("set-cookie")
            .find_map(|header| {
                let (cookie_name, value) = header.split(';').next()?.split_once('=')?;
                cookie_name
                    .eq_ignore_ascii_case(name)
                    .then(|| value.to_owned())
            })
            .unwrap_or_else(|| panic!("missing Set-Cookie {name}"))
    }
}
