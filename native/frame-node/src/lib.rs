//! `@inframe/frame-node` — a dependency-free Node-API addon that maps
//! Inframe zero-copy frame sections inside the Node.js process.
//!
//! The daemon creates a pagefile-backed section (`frame/create`) and duplicates
//! the section handle into the Node process (`frame/duplicate`). Node's own API
//! surface has no FFI, so this tiny addon resolves the N-API entry points from
//! the host `node.exe` at load time (no `node.lib` / `napi` crate needed) and
//! exposes:
//!
//! - `mapRead(handle, size)` → `Buffer` with a copy of the mapped pixels
//! - `mapWrite(handle, size, offset, value)` → writes one byte through the mapping
//! - `closeHandle(handle)` → closes the duplicated handle in this process
//!
//! Bytes are read/written directly from the shared section via
//! `MapViewOfFile`; no Base64 or IPC blob copy is involved.

use std::ffi::{c_char, c_void, CString};
use std::sync::OnceLock;

use windows::core::PCSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE, HMODULE};
use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows::Win32::System::Memory::{MapViewOfFile, UnmapViewOfFile, FILE_MAP_ALL_ACCESS};

type NapiEnv = *mut c_void;
type NapiValue = *mut c_void;
type NapiCallbackInfo = *mut c_void;
type NapiCallback = unsafe extern "C" fn(NapiEnv, NapiCallbackInfo) -> NapiValue;

#[derive(Clone, Copy)]
struct NapiApi {
    get_cb_info: unsafe extern "C" fn(
        NapiEnv,
        NapiCallbackInfo,
        *mut usize,
        *mut NapiValue,
        *mut NapiValue,
        *mut *mut c_void,
    ) -> i32,
    get_value_double: unsafe extern "C" fn(NapiEnv, NapiValue, *mut f64) -> i32,
    create_buffer_copy: unsafe extern "C" fn(
        NapiEnv,
        usize,
        *const c_void,
        *mut *mut c_void,
        *mut NapiValue,
    ) -> i32,
    create_function: unsafe extern "C" fn(
        NapiEnv,
        *const c_char,
        usize,
        NapiCallback,
        *mut c_void,
        *mut NapiValue,
    ) -> i32,
    set_named_property: unsafe extern "C" fn(NapiEnv, NapiValue, *const c_char, NapiValue) -> i32,
    throw_error: unsafe extern "C" fn(NapiEnv, *const c_char, *const c_char) -> i32,
    get_undefined: unsafe extern "C" fn(NapiEnv, *mut NapiValue) -> i32,
}

static API: OnceLock<NapiApi> = OnceLock::new();

fn api() -> Option<&'static NapiApi> {
    API.get()
}

unsafe fn load_sym<T: Copy>(module: HMODULE, name: &[u8]) -> Result<T, String> {
    let Some(proc) = GetProcAddress(module, PCSTR(name.as_ptr())) else {
        return Err(format!(
            "missing N-API symbol {}",
            String::from_utf8_lossy(&name[..name.len().saturating_sub(1)])
        ));
    };
    Ok(std::mem::transmute_copy(&proc))
}

unsafe fn resolve(module: HMODULE) -> Result<NapiApi, String> {
    Ok(NapiApi {
        get_cb_info: load_sym(module, b"napi_get_cb_info\0")?,
        get_value_double: load_sym(module, b"napi_get_value_double\0")?,
        create_buffer_copy: load_sym(module, b"napi_create_buffer_copy\0")?,
        create_function: load_sym(module, b"napi_create_function\0")?,
        set_named_property: load_sym(module, b"napi_set_named_property\0")?,
        throw_error: load_sym(module, b"napi_throw_error\0")?,
        get_undefined: load_sym(module, b"napi_get_undefined\0")?,
    })
}

unsafe fn throw(env: NapiEnv, message: &str) {
    let Some(api) = api() else { return };
    if let Ok(c) = CString::new(message) {
        let _ = (api.throw_error)(env, std::ptr::null(), c.as_ptr());
    }
}

unsafe fn callback_args(
    env: NapiEnv,
    info: NapiCallbackInfo,
    count: usize,
) -> Option<[NapiValue; 4]> {
    let api = api()?;
    let mut argv: [NapiValue; 4] = [std::ptr::null_mut(); 4];
    let mut argc = count;
    let status = (api.get_cb_info)(
        env,
        info,
        &mut argc,
        argv.as_mut_ptr(),
        std::ptr::null_mut(),
        std::ptr::null_mut(),
    );
    if status != 0 || argc < count {
        return None;
    }
    Some(argv)
}

unsafe fn number_arg(env: NapiEnv, value: NapiValue) -> Option<f64> {
    let api = api()?;
    let mut n = 0.0f64;
    if (api.get_value_double)(env, value, &mut n) != 0 || !n.is_finite() {
        return None;
    }
    Some(n)
}

fn int_arg(n: f64) -> Option<u64> {
    // Handles are small Windows kernel handle values and sizes fit in f64's
    // exact integer range; reject negatives/fractions/NaN.
    if n.is_finite() && n >= 0.0 && n.fract() == 0.0 && n <= 9_007_199_254_740_991.0 {
        Some(n as u64)
    } else {
        None
    }
}

unsafe fn return_undefined(env: NapiEnv) -> NapiValue {
    let Some(api) = api() else { return std::ptr::null_mut() };
    let mut out: NapiValue = std::ptr::null_mut();
    if (api.get_undefined)(env, &mut out) != 0 {
        return std::ptr::null_mut();
    }
    out
}

/// `mapRead(handle: number, size: number): Buffer`
unsafe extern "C" fn map_read(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let Some(args) = callback_args(env, info, 2) else {
        throw(env, "mapRead(handle, size) expects 2 arguments");
        return std::ptr::null_mut();
    };
    let (Some(handle), Some(size)) = (number_arg(env, args[0]), number_arg(env, args[1])) else {
        throw(env, "handle and size must be finite numbers");
        return std::ptr::null_mut();
    };
    let (Some(handle), Some(size)) = (int_arg(handle), int_arg(size)) else {
        throw(env, "handle and size must be non-negative integers");
        return std::ptr::null_mut();
    };
    let Ok(size) = usize::try_from(size) else {
        throw(env, "size does not fit in usize");
        return std::ptr::null_mut();
    };
    if size == 0 || handle == 0 {
        throw(env, "mapRead requires a non-zero handle and size");
        return std::ptr::null_mut();
    }
    let mapping = HANDLE(handle as usize as *mut c_void);
    let view = MapViewOfFile(mapping, FILE_MAP_ALL_ACCESS, 0, 0, size);
    if view.Value.is_null() {
        throw(
            env,
            "MapViewOfFile failed for the duplicated frame handle (is it valid in this process?)",
        );
        return std::ptr::null_mut();
    }
    let data = std::slice::from_raw_parts(view.Value as *const u8, size).to_vec();
    let _ = UnmapViewOfFile(view);

    let Some(api) = api() else { return std::ptr::null_mut() };
    let mut result: NapiValue = std::ptr::null_mut();
    let status = (api.create_buffer_copy)(
        env,
        data.len(),
        data.as_ptr() as *const c_void,
        std::ptr::null_mut(),
        &mut result,
    );
    if status != 0 {
        throw(env, "napi_create_buffer_copy failed");
        return std::ptr::null_mut();
    }
    result
}

/// `mapWrite(handle: number, size: number, offset: number, value: number): undefined`
unsafe extern "C" fn map_write(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let Some(args) = callback_args(env, info, 4) else {
        throw(env, "mapWrite(handle, size, offset, value) expects 4 arguments");
        return std::ptr::null_mut();
    };
    let values = (
        number_arg(env, args[0]),
        number_arg(env, args[1]),
        number_arg(env, args[2]),
        number_arg(env, args[3]),
    );
    let (Some(h), Some(s), Some(o), Some(v)) = values else {
        throw(env, "mapWrite arguments must be finite numbers");
        return std::ptr::null_mut();
    };
    let (Some(handle), Some(size), Some(offset), Some(value)) =
        (int_arg(h), int_arg(s), int_arg(o), int_arg(v))
    else {
        throw(env, "mapWrite arguments must be non-negative integers");
        return std::ptr::null_mut();
    };
    if handle == 0 || size == 0 || offset >= size || value > 255 {
        throw(env, "mapWrite arguments out of range (handle/size non-zero, offset < size, value 0..=255)");
        return std::ptr::null_mut();
    }
    let Ok(size) = usize::try_from(size) else {
        throw(env, "size does not fit in usize");
        return std::ptr::null_mut();
    };
    let mapping = HANDLE(handle as usize as *mut c_void);
    let view = MapViewOfFile(mapping, FILE_MAP_ALL_ACCESS, 0, 0, size);
    if view.Value.is_null() {
        throw(
            env,
            "MapViewOfFile failed for the duplicated frame handle (is it valid in this process?)",
        );
        return std::ptr::null_mut();
    }
    let ptr = (view.Value as *mut u8).add(offset as usize);
    std::ptr::write_volatile(ptr, value as u8);
    let _ = UnmapViewOfFile(view);
    return_undefined(env)
}

/// `closeHandle(handle: number): undefined`
unsafe extern "C" fn close_handle(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let Some(args) = callback_args(env, info, 1) else {
        throw(env, "closeHandle(handle) expects 1 argument");
        return std::ptr::null_mut();
    };
    let Some(handle) = number_arg(env, args[0]).and_then(int_arg) else {
        throw(env, "handle must be a non-negative integer");
        return std::ptr::null_mut();
    };
    if handle == 0 {
        throw(env, "closeHandle requires a non-zero handle");
        return std::ptr::null_mut();
    }
    if CloseHandle(HANDLE(handle as usize as *mut c_void)).is_err() {
        throw(env, "CloseHandle failed for the duplicated frame handle");
        return std::ptr::null_mut();
    }
    return_undefined(env)
}

unsafe fn init_module(env: NapiEnv, exports: NapiValue) -> NapiValue {
    let Ok(module) = GetModuleHandleW(None) else {
        return std::ptr::null_mut();
    };
    let Ok(resolved) = resolve(module) else {
        return std::ptr::null_mut();
    };
    let api = API.get_or_init(|| resolved);

    let functions: [(&[u8], NapiCallback); 3] = [
        (b"mapRead\0", map_read as NapiCallback),
        (b"mapWrite\0", map_write as NapiCallback),
        (b"closeHandle\0", close_handle as NapiCallback),
    ];
    for (name, callback) in functions {
        let mut func: NapiValue = std::ptr::null_mut();
        if (api.create_function)(
            env,
            name.as_ptr() as *const c_char,
            0,
            callback,
            std::ptr::null_mut(),
            &mut func,
        ) != 0
        {
            return std::ptr::null_mut();
        }
        if (api.set_named_property)(
            env,
            exports,
            name.as_ptr() as *const c_char,
            func,
        ) != 0
        {
            return std::ptr::null_mut();
        }
    }
    exports
}

/// Node-API entry point resolved by Node when loading this `.node` addon.
#[no_mangle]
pub unsafe extern "C" fn napi_register_module_v1(env: NapiEnv, exports: NapiValue) -> NapiValue {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        init_module(env, exports)
    })) {
        Ok(value) => value,
        Err(_) => std::ptr::null_mut(),
    }
}
