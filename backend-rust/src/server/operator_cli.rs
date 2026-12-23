use super::encode_current_password;
use chrono::Utc;
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    env,
    error::Error,
    io::{self, IsTerminal, Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};

type CliResult<T> = Result<T, Box<dyn Error + Send + Sync>>;

#[derive(Clone, Copy)]
pub enum Command {
    CreateSuperuser,
    ChangePassword,
}

impl Command {
    pub fn from_arg(value: &str) -> Option<Self> {
        match value {
            "createsuperuser" => Some(Self::CreateSuperuser),
            "changepassword" => Some(Self::ChangePassword),
            _ => None,
        }
    }
}

pub fn run(action: Command, arguments: impl Iterator<Item = String>) -> CliResult<()> {
    let options = Options::parse(action, arguments)?;
    let mut connection = open_database(&options.database)?;
    if !io::stdin().is_terminal() {
        return Err("Estos comandos requieren un terminal para introducir la contraseña.".into());
    }
    let username = match options.username {
        Some(username) => username,
        None if matches!(action, Command::ChangePassword) => env::var("USER")
            .or_else(|_| env::var("USERNAME"))
            .map_err(|_| "Indica el nombre de usuario.")?,
        None => prompt("Nombre de usuario: ")?,
    };
    validate_username(&username)?;

    match action {
        Command::CreateSuperuser => {
            if user_id(&connection, &username)?.is_some() {
                return Err("Ese nombre de usuario ya existe.".into());
            }
            let email = match options.email {
                Some(email) => email,
                None => prompt("Correo electrónico (opcional): ")?,
            };
            if !email.is_empty() && !valid_email(&email) {
                return Err("Introduzca una dirección de correo electrónico válida.".into());
            }
            let encoded = interactive_password(&[&username, &email])?;
            create_superuser(&mut connection, &username, &email, &encoded)?;
            println!("Superusuario creado correctamente.");
        }
        Command::ChangePassword => {
            let account = connection
                .query_row(
                    "SELECT id,first_name,last_name,email FROM auth_user WHERE username=?1",
                    [&username],
                    |row| {
                        Ok((
                            row.get::<_, i64>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, String>(3)?,
                        ))
                    },
                )
                .optional()?
                .ok_or("El usuario no existe.")?;
            let encoded = interactive_password(&[&username, &account.1, &account.2, &account.3])?;
            change_password(&mut connection, account.0, &username, &encoded)?;
            println!("Contraseña actualizada correctamente.");
        }
    }
    Ok(())
}

struct Options {
    database: PathBuf,
    username: Option<String>,
    email: Option<String>,
}

impl Options {
    fn parse(action: Command, mut arguments: impl Iterator<Item = String>) -> CliResult<Self> {
        let mut database = None;
        let mut username = None;
        let mut email = None;
        while let Some(argument) = arguments.next() {
            match argument.as_str() {
                "--database" if database.is_none() => {
                    database = Some(PathBuf::from(
                        arguments.next().ok_or("Indica la ruta de SQLite.")?,
                    ));
                }
                "--username" if username.is_none() => {
                    username = Some(arguments.next().ok_or("Indica el nombre de usuario.")?);
                }
                "--email" if matches!(action, Command::CreateSuperuser) && email.is_none() => {
                    email = Some(arguments.next().ok_or("Indica el correo electrónico.")?);
                }
                value
                    if matches!(action, Command::ChangePassword)
                        && username.is_none()
                        && !value.starts_with('-') =>
                {
                    username = Some(argument)
                }
                _ => {
                    return Err(
                        "Opción no válida. Usa --database y, si procede, --username o --email."
                            .into(),
                    );
                }
            }
        }
        Ok(Self {
            database: database
                .or_else(|| env::var_os("DATABASE_PATH").map(PathBuf::from))
                .ok_or("Indica --database con la ruta de SQLite.")?,
            username,
            email,
        })
    }
}

fn open_database(path: &Path) -> rusqlite::Result<Connection> {
    let database = cents_storage::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    database.busy_timeout(Duration::from_secs(20))?;
    Ok(database)
}

fn user_id(connection: &Connection, username: &str) -> rusqlite::Result<Option<i64>> {
    connection
        .query_row(
            "SELECT id FROM auth_user WHERE username=?1",
            [username],
            |row| row.get(0),
        )
        .optional()
}

fn create_superuser(
    connection: &mut Connection,
    username: &str,
    email: &str,
    encoded: &str,
) -> CliResult<()> {
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if user_id(&transaction, username)?.is_some() {
        return Err("Ese nombre de usuario ya existe.".into());
    }
    transaction.execute(
        "INSERT INTO auth_user
         (password,last_login,is_superuser,username,first_name,last_name,email,is_staff,is_active,date_joined)
         VALUES (?1,NULL,1,?2,'','',?3,1,1,?4)",
        params![encoded,username,email,Utc::now().format("%Y-%m-%d %H:%M:%S%.6f").to_string()],
    )?;
    transaction.commit()?;
    Ok(())
}

fn change_password(
    connection: &mut Connection,
    id: i64,
    username: &str,
    encoded: &str,
) -> CliResult<()> {
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let affected = transaction.execute(
        "UPDATE auth_user SET password=?1 WHERE id=?2 AND username=?3",
        params![encoded, id, username],
    )?;
    if affected != 1 {
        return Err("El usuario ya no existe o cambió de nombre.".into());
    }
    transaction.commit()?;
    Ok(())
}

pub(super) fn validate_username(username: &str) -> Result<(), &'static str> {
    if username.is_empty()
        || username.chars().count() > 150
        || !username.chars().all(|character| {
            character.is_alphanumeric() || matches!(character, '@' | '.' | '+' | '-' | '_')
        })
    {
        return Err("Nombre de usuario no válido.");
    }
    Ok(())
}

fn valid_email(email: &str) -> bool {
    email.len() <= 254
        && !email.chars().any(char::is_whitespace)
        && email.split_once('@').is_some_and(|(local, domain)| {
            !local.is_empty()
                && !domain.contains('@')
                && (domain == "localhost"
                    || domain
                        .split_once('.')
                        .is_some_and(|(first, last)| !first.is_empty() && !last.is_empty()))
        })
}

fn prompt(label: &str) -> io::Result<String> {
    eprint!("{label}");
    io::stderr().flush()?;
    let mut line = String::new();
    if io::stdin().read_line(&mut line)? == 0 {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "Entrada cancelada.",
        ));
    }
    Ok(line.trim().to_owned())
}

fn interactive_password(attributes: &[&str]) -> CliResult<String> {
    loop {
        let password = hidden_password("Contraseña: ")?;
        let confirmation = hidden_password("Contraseña (de nuevo): ")?;
        if password != confirmation {
            eprintln!("Las contraseñas no coinciden.");
        } else if let Some(error) = password_error(&password, attributes) {
            eprintln!("{error}");
        } else {
            return Ok(encode_current_password(&password));
        }
    }
}

pub(super) fn password_error(password: &str, attributes: &[&str]) -> Option<&'static str> {
    if !(8..=1024).contains(&password.chars().count()) {
        return Some("La contraseña debe tener entre 8 y 1024 caracteres.");
    }
    if password.chars().all(char::is_numeric) {
        return Some("La contraseña debe contener algo más que números.");
    }
    let candidate = password.to_lowercase();
    if attributes
        .iter()
        .any(|attribute| similar(&candidate, &attribute.to_lowercase()))
    {
        return Some("La contraseña se parece demasiado a los datos del usuario.");
    }
    let hash = Sha256::digest(candidate.trim().as_bytes());
    // SHA-256 prefixes of Django's packaged CommonPasswordValidator dictionary.
    let common = include_bytes!("common_passwords.sha256-prefix");
    if common
        .as_chunks::<8>()
        .0
        .binary_search_by(|saved| saved.as_slice().cmp(&hash[..8]))
        .is_ok()
    {
        return Some("Esta contraseña es demasiado común.");
    }
    if !password.chars().any(|c| c.is_uppercase())
        || !password.chars().any(|c| c.is_lowercase())
        || !password.chars().any(|c| c.is_ascii_digit())
        || !password
            .chars()
            .any(|c| !c.is_alphanumeric() && !c.is_whitespace() && !c.is_control())
    {
        return Some("Incluye una mayúscula, una minúscula, un número y un símbolo.");
    }
    None
}

fn similar(password: &str, attribute: &str) -> bool {
    let length = password.chars().count();
    let mut available = HashMap::<char, usize>::new();
    for character in password.chars() {
        *available.entry(character).or_default() += 1;
    }
    attribute
        .split(|character: char| !character.is_alphanumeric() && character != '_')
        .chain([attribute])
        .filter(|part| !part.is_empty())
        .any(|part| {
            let mut remaining = available.clone();
            let mut overlap = 0;
            let mut part_length = 0;
            for character in part.chars() {
                part_length += 1;
                if let Some(count) = remaining.get_mut(&character).filter(|count| **count > 0) {
                    *count -= 1;
                    overlap += 1;
                }
            }
            20 * overlap >= 7 * (length + part_length)
        })
}

fn hidden_password(label: &str) -> io::Result<String> {
    let guard = terminal::Hidden::enter()?;
    eprint!("{label}");
    io::stderr().flush()?;
    let password = read_hidden_line(&mut io::stdin().lock());
    drop(guard);
    eprintln!();
    password
}

fn read_hidden_line(reader: &mut impl Read) -> io::Result<String> {
    let mut input = Vec::new();
    loop {
        let mut byte = [0];
        reader.read_exact(&mut byte)?;
        match byte[0] {
            b'\n' | b'\r' => break,
            3 | 4 | 26 => {
                return Err(io::Error::new(
                    io::ErrorKind::Interrupted,
                    "Entrada cancelada.",
                ));
            }
            8 | 127 => {
                let last = input
                    .iter()
                    .rposition(|byte| byte & 0b1100_0000 != 0b1000_0000)
                    .unwrap_or(0);
                input.truncate(last);
            }
            value => input.push(value),
        }
    }
    String::from_utf8(input)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "Entrada UTF-8 no válida."))
}

#[cfg(unix)]
mod terminal {
    use std::{
        io,
        process::{Command, Stdio},
    };

    pub struct Hidden(String);

    impl Hidden {
        pub fn enter() -> io::Result<Self> {
            let status = Command::new("stty")
                .arg("-g")
                .stdin(Stdio::inherit())
                .output()?;
            if !status.status.success() {
                return Err(io::Error::other("No se pudo consultar el terminal."));
            }
            let mode = String::from_utf8(status.stdout).map_err(io::Error::other)?;
            let saved = Self(mode.trim().to_owned());
            if !Command::new("stty")
                .args(["-echo", "-icanon", "-isig", "min", "1", "time", "0"])
                .stdin(Stdio::inherit())
                .status()?
                .success()
            {
                return Err(io::Error::other(
                    "No se pudo desactivar el eco del terminal.",
                ));
            }
            Ok(saved)
        }
    }

    impl Drop for Hidden {
        fn drop(&mut self) {
            let _ = Command::new("stty")
                .arg(&self.0)
                .stdin(Stdio::inherit())
                .status();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::{random_string, verify_password};

    #[test]
    fn provisions_and_rotates_operator_credentials() {
        let mut connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE auth_user(
            id INTEGER PRIMARY KEY, password TEXT NOT NULL, last_login TEXT,
            is_superuser BOOLEAN NOT NULL, username TEXT UNIQUE NOT NULL, first_name TEXT NOT NULL,
            last_name TEXT NOT NULL, email TEXT NOT NULL, is_staff BOOLEAN NOT NULL,
            is_active BOOLEAN NOT NULL, date_joined TEXT NOT NULL
        )",
            )
            .unwrap();
        let original = random_string(28);
        let replacement = random_string(29);
        let encoded = encode_current_password(&original);
        create_superuser(
            &mut connection,
            "operator-fixture",
            "operator@example.test",
            &encoded,
        )
        .unwrap();
        assert!(create_superuser(&mut connection, "operator-fixture", "", &encoded).is_err());
        let original_state = connection.query_row(
            "SELECT id, password, is_staff AND is_superuser AND is_active AND last_login IS NULL, date_joined FROM auth_user",
            [],
            |row| Ok((row.get::<_,i64>(0)?,row.get::<_,String>(1)?,row.get::<_,bool>(2)?,row.get::<_,String>(3)?)),
        ).unwrap();
        assert!(original_state.2);
        assert_eq!(verify_password(&original, &original_state.1), Some(false));
        let new_encoding = encode_current_password(&replacement);
        assert!(
            change_password(&mut connection, original_state.0, "missing", &new_encoding).is_err()
        );
        change_password(
            &mut connection,
            original_state.0,
            "operator-fixture",
            &new_encoding,
        )
        .unwrap();
        let updated = connection
            .query_row("SELECT password,date_joined FROM auth_user", [], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .unwrap();
        assert_eq!(verify_password(&original, &updated.0), None);
        assert_eq!(verify_password(&replacement, &updated.0), Some(false));
        assert_eq!(updated.1, original_state.3);
    }

    #[test]
    fn hidden_input_recognizes_backspace_and_cancellation() {
        let secret = random_string(23);
        let input = format!("{secret}é\x7f\r");
        assert_eq!(read_hidden_line(&mut input.as_bytes()).unwrap(), secret);
        assert_eq!(
            read_hidden_line(&mut &[3][..]).unwrap_err().kind(),
            io::ErrorKind::Interrupted
        );
    }

    #[test]
    fn operator_password_policy_uses_djangos_common_and_similarity_checks() {
        assert_eq!(
            password_error("password1234", &[]),
            Some("Esta contraseña es demasiado común.")
        );
        assert!(similar("comptabilité123", "Comptabilité"));
        assert!(password_error("012345678901", &[]).is_some());
        for invalid in [
            "Xa!2abc", "ab!23456", "AB!23456", "Ab!cdefg", "Abcdefg1", "Abcdef1 ",
        ] {
            assert!(password_error(invalid, &[]).is_some());
        }
        assert!(password_error("Ñandú9!z", &["synthetic-operator"]).is_none());
    }

    #[test]
    fn operator_commands_keep_credentials_out_of_arguments_and_require_a_database() {
        let secret = random_string(24);
        let args = ["--password".into(), secret.clone()];
        let error = Options::parse(Command::CreateSuperuser, args.into_iter())
            .err()
            .unwrap();
        assert!(!error.to_string().contains(&secret));
        let directory = tempfile::tempdir().unwrap();
        let nonexistent = directory.path().join("uninitialized.sqlite3");
        assert!(open_database(&nonexistent).is_err());
        assert!(!nonexistent.exists());
    }
}

#[cfg(windows)]
mod terminal {
    use std::{ffi::c_void, io};

    type Handle = *mut c_void;

    #[link(name = "Kernel32")]
    unsafe extern "system" {
        fn GetStdHandle(kind: u32) -> Handle;
        fn GetConsoleMode(handle: Handle, mode: *mut u32) -> i32;
        fn SetConsoleMode(handle: Handle, mode: u32) -> i32;
    }

    pub struct Hidden {
        handle: Handle,
        mode: u32,
    }

    impl Hidden {
        pub fn enter() -> io::Result<Self> {
            const STD_INPUT_HANDLE: u32 = (-10_i32) as u32;
            const ENABLE_PROCESSED_INPUT: u32 = 1;
            const ENABLE_LINE_INPUT: u32 = 2;
            const ENABLE_ECHO_INPUT: u32 = 4;
            // These are the current process's console handle and an initialized mode destination.
            unsafe {
                let handle = GetStdHandle(STD_INPUT_HANDLE);
                let mut mode = 0;
                if GetConsoleMode(handle, &mut mode) == 0
                    || SetConsoleMode(
                        handle,
                        mode & !(ENABLE_PROCESSED_INPUT | ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT),
                    ) == 0
                {
                    return Err(io::Error::last_os_error());
                }
                Ok(Self { handle, mode })
            }
        }
    }

    impl Drop for Hidden {
        fn drop(&mut self) {
            // The console handle remains owned by the process.
            unsafe { SetConsoleMode(self.handle, self.mode) };
        }
    }
}
