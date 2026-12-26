//! Receipt validation and storage shared by manual transactions and the operator.
use rusqlite::Connection;
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
};

pub const MAX_BYTES: usize = 10 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UploadedAttachment {
    pub name: String,
    pub content_type: String,
    pub bytes: Vec<u8>,
}

impl UploadedAttachment {
    pub fn file_name(&self) -> &str {
        self.name.rsplit(['/', '\\']).next().unwrap_or_default()
    }

    fn extension(&self) -> String {
        Path::new(self.file_name())
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase()
    }

    pub fn expected_type(&self) -> Option<&'static str> {
        match self.extension().as_str() {
            "jpg" | "jpeg" => Some("image/jpeg"),
            "png" => Some("image/png"),
            "webp" => Some("image/webp"),
            "pdf" => Some("application/pdf"),
            _ => None,
        }
    }

    pub(crate) fn validate(&self) -> Result<(), &'static str> {
        if self.expected_type() != Some(self.content_type.as_str()) {
            return Err("Solo se permiten imágenes JPG/PNG/WEBP o PDF.");
        }
        if self.file_name().chars().count() > 255 {
            return Err("El nombre del archivo no puede superar los 255 caracteres.");
        }
        if self.bytes.len() > MAX_BYTES {
            return Err("El archivo no puede superar 10 MB.");
        }
        let bytes = &self.bytes;
        let valid = match self.content_type.as_str() {
            "image/jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
            "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
            "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
            _ => bytes.starts_with(b"%PDF-"),
        };
        if !valid {
            return Err("El contenido del archivo no coincide con el formato indicado.");
        }
        Ok(())
    }

    /// The caller must commit the file only after committing its SQLite transaction.
    pub fn store<'a>(
        &self,
        db: &Connection,
        root: &'a Path,
        date: &str,
    ) -> rusqlite::Result<PendingFile<'a>> {
        let prefix = date
            .get(..7)
            .filter(|s| {
                s.as_bytes()[4] == b'-'
                    && s.bytes()
                        .enumerate()
                        .all(|(i, b)| i == 4 || b.is_ascii_digit())
            })
            .ok_or(rusqlite::Error::InvalidQuery)?;
        let directory = format!("tickets/{}/{}", &prefix[..4], &prefix[5..]);
        fs::create_dir_all(root.join(&directory)).map_err(|_| rusqlite::Error::InvalidQuery)?;
        for _ in 0..3 {
            let id: String =
                db.query_row("SELECT lower(hex(randomblob(16)))", [], |row| row.get(0))?;
            let relative = format!("{directory}/{id}.{}", self.extension());
            let mut file = match OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(root.join(&relative))
            {
                Ok(file) => file,
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(_) => return Err(rusqlite::Error::InvalidQuery),
            };
            let pending = PendingFile {
                root,
                relative,
                committed: false,
            };
            let result = cents_storage::encode(cents_storage::MEDIA, &self.bytes)
                .and_then(|bytes| file.write_all(&bytes));
            drop(file);
            result.map_err(|_| rusqlite::Error::InvalidQuery)?;
            return Ok(pending);
        }
        Err(rusqlite::Error::InvalidQuery)
    }
}

pub struct PendingFile<'a> {
    root: &'a Path,
    relative: String,
    committed: bool,
}
impl PendingFile<'_> {
    pub fn relative(&self) -> &str {
        &self.relative
    }
    pub fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for PendingFile<'_> {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_file(self.root.join(&self.relative));
        }
    }
}
