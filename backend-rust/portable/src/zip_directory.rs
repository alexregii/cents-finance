use std::collections::HashSet;
use std::io::{Read, Seek, SeekFrom};
use zip::ZipArchive;
use zip::read::Config;
use zip::result::ZipError;
use zip::unstable::read::ZipIterable;

#[derive(Debug)]
pub enum ZipDirectoryError {
    Invalid(ZipError),
    TooManyEntries,
    DuplicateNames,
}

impl From<ZipError> for ZipDirectoryError {
    fn from(error: ZipError) -> Self {
        Self::Invalid(error)
    }
}

/// Check the central directory before opening its entries by name.
pub fn open_validated_zip<R: Read + Seek>(
    mut reader: R,
    max_entries: Option<usize>,
) -> Result<ZipArchive<R>, ZipDirectoryError> {
    let count = {
        let mut directory = ZipIterable::try_new(&mut reader, Config::default())?;
        let count = directory.len();
        if max_entries.is_some_and(|max| count > max) {
            return Err(ZipDirectoryError::TooManyEntries);
        }
        let entries = directory.files()?;
        let mut names = HashSet::new();
        for entry in &mut *entries {
            if !names.insert(entry?.name()?.into_owned()) {
                return Err(ZipDirectoryError::DuplicateNames);
            }
        }
        check_directory_end(entries.reader_mut())?;
        count
    };

    let archive = ZipArchive::new(reader)?;
    if archive.has_duplicate_names() {
        return Err(ZipDirectoryError::DuplicateNames);
    }
    if archive.len() != count {
        return Err(ZipError::InvalidArchive("Inconsistent central directory count".into()).into());
    }
    Ok(archive)
}

fn check_directory_end(reader: &mut (impl Read + Seek)) -> Result<(), ZipError> {
    // The iterator stops at the declared count, so also check the next record.
    let mut signature = [0; 4];
    reader.read_exact(&mut signature)?;
    if &signature == b"PK\x05\x05" {
        let mut length = [0; 2];
        reader.read_exact(&mut length)?;
        reader.seek(SeekFrom::Current(i64::from(u16::from_le_bytes(length))))?;
        reader.read_exact(&mut signature)?;
    }
    if !matches!(&signature, b"PK\x05\x06" | b"PK\x06\x06") {
        return Err(ZipError::InvalidArchive(
            "Invalid end of central directory".into(),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};
    use zip::ZipWriter;
    use zip::write::SimpleFileOptions;

    #[test]
    fn accepts_commented_zip32_and_zip64_and_counts_entries_before_indexing() {
        for zip64 in [false, true] {
            let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
            writer.set_comment("Synthetic receipt archive").unwrap();
            if zip64 {
                writer.set_raw_zip64_extensible_data_sector(Box::new([]));
            }
            writer
                .start_file("media/recibo-ñ.pdf", SimpleFileOptions::default())
                .unwrap();
            writer.write_all(b"receipt").unwrap();
            let bytes = writer.finish().unwrap().into_inner();
            let archive = open_validated_zip(Cursor::new(&bytes), Some(1)).unwrap();
            assert_eq!(archive.len(), 1);
            assert!(matches!(
                open_validated_zip(Cursor::new(&bytes), Some(0)),
                Err(ZipDirectoryError::TooManyEntries)
            ));
        }
    }
}
