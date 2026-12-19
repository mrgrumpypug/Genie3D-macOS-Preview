//! Native-only, QR-pinned TLS identity. Private material never enters the renderer.
use std::{path::Path, io::Write};
use serde::{Serialize, Deserialize};
use sha2::{Digest, Sha256};

#[derive(Serialize, Deserialize)]
pub struct TlsIdentity { pub certificate_pem: String, pub private_key_pem: String }
impl TlsIdentity {
    pub fn create() -> Result<Self, String> {
        let certificate = rcgen::generate_simple_self_signed(vec!["genie3d.local".into()]).map_err(|_| "Could not create this computer's connection identity.")?;
        Ok(Self { certificate_pem: certificate.cert.pem(), private_key_pem: certificate.signing_key.serialize_pem() })
    }
    pub fn pin(&self) -> Result<String, String> {
        let certificate = rustls_pemfile::certs(&mut self.certificate_pem.as_bytes()).next().ok_or("Missing certificate.")?.map_err(|_| "Invalid certificate.")?;
        Ok(Sha256::digest(certificate.as_ref()).iter().map(|byte| format!("{byte:02x}")).collect())
    }
    pub fn load_or_create(directory: &Path) -> Result<Self, String> {
        let file = directory.join("companion-native-tls.dpapi");
        if file.exists() {
            let bytes = read_secret(&file)?;
            return serde_json::from_slice(&bytes).map_err(|_| "Saved connection identity is invalid. It has not been replaced.".into());
        }
        std::fs::create_dir_all(directory).map_err(|_| "Could not create private connection storage.")?;
        let identity = Self::create()?;
        let bytes = serde_json::to_vec(&identity).map_err(|_| "Could not encode connection identity.")?;
        write_secret(&file, &bytes)?;
        Ok(identity)
    }
}

#[cfg(windows)]
fn protect(bytes: &[u8], decrypt: bool) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::{CRYPT_INTEGER_BLOB, CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN}};
    if bytes.len() > 262144 { return Err("Protected connection record is too large.".into()); }
    let input = CRYPT_INTEGER_BLOB { cbData: bytes.len() as u32, pbData: bytes.as_ptr() as *mut u8 };
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    let succeeded = unsafe {
        if decrypt { CryptUnprotectData(&input, std::ptr::null_mut(), std::ptr::null(), std::ptr::null_mut(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output) }
        else { CryptProtectData(&input, std::ptr::null(), std::ptr::null(), std::ptr::null_mut(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output) }
    };
    if succeeded == 0 { return Err("Windows could not protect or unlock this user's connection record.".into()); }
    let result = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe { std::ptr::write_bytes(output.pbData, 0, output.cbData as usize); LocalFree(output.pbData.cast()); }
    Ok(result)
}
#[cfg(not(windows))]
fn protect(bytes: &[u8], _decrypt: bool) -> Result<Vec<u8>, String> {
    if bytes.len() > 262144 {
        return Err("Protected connection record is too large.".into());
    }
    Ok(bytes.to_vec())
}

pub fn read_secret(path: &Path) -> Result<Vec<u8>, String> {
    let metadata = std::fs::metadata(path).map_err(|_| "Could not read protected connection record.")?;
    if metadata.len() > 262144 { return Err("Protected connection record is too large.".into()); }
    protect(&std::fs::read(path).map_err(|_| "Could not read protected connection record.")?, true)
}
pub fn write_secret(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let encrypted = protect(bytes, false)?;
    let mut nonce = [0u8; 16]; getrandom::fill(&mut nonce).map_err(|_| "Secure randomness is unavailable.")?;
    let suffix: String = nonce.iter().map(|b| format!("{b:02x}")).collect();
    let temporary = path.with_extension(format!("{suffix}.tmp"));
    let result = (|| {
        let mut options = std::fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary).map_err(|_| "Could not prepare private connection storage.")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o600))
                .map_err(|_| "Could not lock down private connection storage.")?;
        }
        file.write_all(&encrypted).and_then(|_| file.sync_all()).map_err(|_| "Could not save protected connection record.")?;
        drop(file);
        replace(&temporary, path)
    })();
    if result.is_err() { let _ = std::fs::remove_file(&temporary); }
    result
}
#[cfg(windows)]
fn replace(from: &Path, to: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH};
    let from: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let to: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) } == 0 { return Err("Could not commit protected connection record.".into()); }
    Ok(())
}
#[cfg(not(windows))]
fn replace(from: &Path, to: &Path) -> Result<(), String> { std::fs::rename(from,to).map_err(|_| "Could not commit protected connection record.".into()) }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn identity_pin_is_exact_certificate_digest_and_per_install_unique() {
        let first = TlsIdentity::create().unwrap(); let second = TlsIdentity::create().unwrap();
        assert_eq!(first.pin().unwrap().len(), 64);
        assert_ne!(first.pin().unwrap(), second.pin().unwrap());
        let decoded: TlsIdentity = serde_json::from_slice(&serde_json::to_vec(&first).unwrap()).unwrap();
        assert_eq!(first.pin().unwrap(), decoded.pin().unwrap());
    }
    #[cfg(windows)]
    #[test]
    fn dpapi_roundtrip_detects_tampering_and_hides_plaintext() {
        let plain = b"private tunnel and certificate key";
        let mut encrypted = protect(plain, false).unwrap();
        assert!(!encrypted.windows(plain.len()).any(|part| part == plain));
        assert_eq!(protect(&encrypted, true).unwrap(), plain);
        let last = encrypted.len()-1; encrypted[last] ^= 1;
        assert!(protect(&encrypted,true).is_err());
    }
}
