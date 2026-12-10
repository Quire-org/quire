//! Windows' Data Protection API, user scope: what quick unlock's key and the GitHub sign-in are sealed
//! with on Windows. Bytes are sealed to the Windows account the app runs as, and only that account can
//! open them again: another account, or a copy of the file taken elsewhere, can't. It is no prompt and
//! no secret from this account's own programs: any program running as this user can ask Windows to
//! open them. With a roaming profile the account's sealing keys travel with it, so the same account
//! signed in on another computer of its domain could open a copy too. Declared here as Windows defines
//! it (crypt32, kernel32).

use std::ffi::c_void;
use zeroize::{Zeroize, Zeroizing};

/// `DATA_BLOB`.
#[repr(C)]
struct Blob {
    len: u32,
    data: *mut u8,
}

/// Never show a prompt of Windows' own.
const UI_FORBIDDEN: u32 = 0x1;

#[link(name = "crypt32")]
unsafe extern "system" {
    fn CryptProtectData(data_in: *const Blob, description: *const u16, entropy: *const Blob, reserved: *const c_void, prompt: *const c_void, flags: u32, data_out: *mut Blob) -> i32;
    fn CryptUnprotectData(data_in: *const Blob, description: *mut *mut u16, entropy: *const Blob, reserved: *const c_void, prompt: *const c_void, flags: u32, data_out: *mut Blob) -> i32;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn LocalFree(mem: *mut c_void) -> *mut c_void;
}

/// Sealed (`seal`) or opened again: what Windows gave back, copied out and wiped where it was.
fn run(input: &[u8], seal: bool) -> Result<Zeroizing<Vec<u8>>, String> {
    let len = u32::try_from(input.len()).map_err(|_| "too much to seal".to_string())?;
    let given = Blob { len, data: input.as_ptr().cast_mut() };
    let mut out = Blob { len: 0, data: std::ptr::null_mut() };
    // SAFETY: `given` points at `input`, alive for the call, which Windows only reads; the optional
    // arguments are null, as the API allows; `out` is ours to fill.
    let ok = unsafe {
        if seal {
            CryptProtectData(&given, std::ptr::null(), std::ptr::null(), std::ptr::null(), std::ptr::null(), UI_FORBIDDEN, &mut out)
        } else {
            CryptUnprotectData(&given, std::ptr::null_mut(), std::ptr::null(), std::ptr::null(), std::ptr::null(), UI_FORBIDDEN, &mut out)
        }
    };
    if ok == 0 || out.data.is_null() {
        return Err(format!("Windows could not {}: {}", if seal { "seal it to this account" } else { "open what was sealed to this account" }, std::io::Error::last_os_error()));
    }
    // SAFETY: on success Windows hands back `out.len` bytes at `out.data`, allocated with LocalAlloc
    // for the caller to free with LocalFree, once, after the last use of the slice.
    let bytes = unsafe {
        let given_back = std::slice::from_raw_parts_mut(out.data, out.len as usize);
        let copy = Zeroizing::new(given_back.to_vec());
        given_back.zeroize();
        LocalFree(out.data.cast());
        copy
    };
    Ok(bytes)
}

/// `secret` sealed to this Windows account.
pub fn protect(secret: &[u8]) -> Result<Vec<u8>, String> {
    run(secret, true).map(|sealed| sealed.to_vec())
}

/// What `protect` sealed, opened again (wiped when dropped).
pub fn unprotect(sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
    run(sealed, false)
}
