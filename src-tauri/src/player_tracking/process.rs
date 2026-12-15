use std::path::{Path, PathBuf};

pub(super) struct ProcessIdentity {
    pub pid: u32,
    pub creation: u64,
    pub executable: PathBuf,
    #[cfg(windows)]
    handle: usize,
}

impl ProcessIdentity {
    // Solo para un Child iniciado con este ejecutable ya validado. Retener su handle de
    // kernel antes de soltar Child: un launcher intermedio puede salir antes de completar
    // OpenProcess/QueryFullProcessImageName. Los endpoints externos deben seguir usando open(),
    // que verifica su ejecutable por separado.
    pub fn from_child(child: &std::process::Child, executable: &Path) -> Result<Self, String> {
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Foundation::{
                CloseHandle, DuplicateHandle, DUPLICATE_SAME_ACCESS,
            };
            use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};
            let current = unsafe { GetCurrentProcess() };
            let mut handle = std::ptr::null_mut();
            if unsafe {
                DuplicateHandle(
                    current,
                    child.as_raw_handle() as _,
                    current,
                    &mut handle,
                    0,
                    0,
                    DUPLICATE_SAME_ACCESS,
                )
            } == 0
            {
                return Err("owned process handle unavailable".into());
            }
            let mut creation = unsafe { std::mem::zeroed() };
            let mut exit = unsafe { std::mem::zeroed() };
            let mut kernel = unsafe { std::mem::zeroed() };
            let mut user = unsafe { std::mem::zeroed() };
            if unsafe { GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) }
                == 0
            {
                unsafe { CloseHandle(handle) };
                return Err("owned process creation identity unavailable".into());
            }
            Ok(Self {
                pid: child.id(),
                creation: ((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64,
                executable: executable.to_path_buf(),
                handle: handle as usize,
            })
        }
        #[cfg(not(windows))]
        {
            let _ = (child, executable);
            Err("process identity unsupported on this platform".into())
        }
    }

    pub fn open(pid: u32, expected: &Path) -> Result<Self, String> {
        #[cfg(windows)]
        {
            use windows_sys::Win32::Foundation::CloseHandle;
            use windows_sys::Win32::System::Threading::{
                GetProcessTimes, OpenProcess, QueryFullProcessImageNameW,
                PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
            };
            let handle = unsafe {
                OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                    0,
                    pid,
                )
            };
            if handle.is_null() {
                return Err("process identity unavailable".into());
            }
            let result = (|| {
                let mut buffer = vec![0u16; 32768];
                let mut len = buffer.len() as u32;
                if unsafe { QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut len) }
                    == 0
                {
                    return Err("process executable unavailable".into());
                }
                let executable = std::fs::canonicalize(PathBuf::from(String::from_utf16_lossy(
                    &buffer[..len as usize],
                )))
                .map_err(|_| "process executable unavailable")?;
                if !same_path(&executable, expected) {
                    return Err("transport belongs to another executable".into());
                }
                let mut creation = unsafe { std::mem::zeroed() };
                let mut exit = unsafe { std::mem::zeroed() };
                let mut kernel = unsafe { std::mem::zeroed() };
                let mut user = unsafe { std::mem::zeroed() };
                if unsafe {
                    GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user)
                } == 0
                {
                    return Err("process creation identity unavailable".into());
                }
                Ok(Self {
                    pid,
                    creation: ((creation.dwHighDateTime as u64) << 32)
                        | creation.dwLowDateTime as u64,
                    executable,
                    handle: handle as usize,
                })
            })();
            if result.is_err() {
                unsafe { CloseHandle(handle) };
            }
            result
        }
        #[cfg(not(windows))]
        {
            let _ = (pid, expected);
            Err("process identity unsupported on this platform".into())
        }
    }

    pub fn running(&self) -> Option<bool> {
        #[cfg(windows)]
        {
            use windows_sys::Win32::{
                Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT},
                System::Threading::WaitForSingleObject,
            };
            match unsafe { WaitForSingleObject(self.handle as _, 0) } {
                WAIT_TIMEOUT => Some(true),
                WAIT_OBJECT_0 => Some(false),
                _ => None,
            }
        }
        #[cfg(not(windows))]
        {
            None
        }
    }

    pub fn request_graceful_close(&self) -> bool {
        #[cfg(windows)]
        {
            use windows_sys::Win32::{
                Foundation::CloseHandle,
                System::Threading::{
                    GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
                },
            };
            let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, self.pid) };
            if handle.is_null() {
                return false;
            }
            let mut creation = unsafe { std::mem::zeroed() };
            let mut exit = unsafe { std::mem::zeroed() };
            let mut kernel = unsafe { std::mem::zeroed() };
            let mut user = unsafe { std::mem::zeroed() };
            let ok = unsafe {
                GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user)
            } != 0;
            unsafe { CloseHandle(handle) };
            let same = (((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64)
                == self.creation;
            if !ok || !same {
                return false;
            }
            post_wm_close_to_pid(self.pid)
        }
        #[cfg(not(windows))]
        {
            false
        }
    }

    pub fn terminate(&self) -> bool {
        // Reabrir con permisos de terminación debe seguir coincidiendo con la identidad del proceso retenido.
        #[cfg(windows)]
        {
            use windows_sys::Win32::{
                Foundation::CloseHandle,
                System::Threading::{
                    GetProcessTimes, OpenProcess, TerminateProcess,
                    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
                },
            };
            let handle = unsafe {
                OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
                    0,
                    self.pid,
                )
            };
            if handle.is_null() {
                return false;
            }
            let mut creation = unsafe { std::mem::zeroed() };
            let mut exit = unsafe { std::mem::zeroed() };
            let mut kernel = unsafe { std::mem::zeroed() };
            let mut user = unsafe { std::mem::zeroed() };
            let ok = unsafe {
                GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user)
            } != 0;
            let same = (((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64)
                == self.creation;
            let terminated = ok && same && unsafe { TerminateProcess(handle, 0) } != 0;
            unsafe { CloseHandle(handle) };
            terminated
        }
        #[cfg(not(windows))]
        {
            false
        }
    }
}

#[cfg(windows)]
impl Drop for ProcessIdentity {
    fn drop(&mut self) {
        unsafe { windows_sys::Win32::Foundation::CloseHandle(self.handle as _) };
    }
}

#[cfg(windows)]
pub(crate) fn post_wm_close_to_pid(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindow, GetWindowThreadProcessId, IsWindowVisible, PostMessageW, GW_OWNER,
        WM_CLOSE,
    };

    struct EnumCloseState {
        target_pid: u32,
        posted: bool,
    }

    unsafe extern "system" fn enum_window_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam as *mut EnumCloseState);
        let mut window_pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut window_pid);
        if window_pid == state.target_pid
            && IsWindowVisible(hwnd) != 0
            && GetWindow(hwnd, GW_OWNER).is_null()
            && PostMessageW(hwnd, WM_CLOSE, 0, 0) != 0
        {
            state.posted = true;
        }
        1
    }

    let mut state = EnumCloseState {
        target_pid: pid,
        posted: false,
    };
    unsafe {
        EnumWindows(Some(enum_window_proc), (&mut state as *mut EnumCloseState) as LPARAM);
    }
    state.posted
}

#[cfg(not(windows))]
pub(crate) fn post_wm_close_to_pid(_pid: u32) -> bool {
    false
}

pub(super) fn same_path(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    {
        left.to_string_lossy()
            .eq_ignore_ascii_case(&right.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

pub(super) fn endpoint_owner(port: u16) -> Result<u32, String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::NetworkManagement::IpHelper::{
            GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
        };
        use windows_sys::Win32::Networking::WinSock::AF_INET;
        let mut bytes = 0;
        unsafe {
            GetExtendedTcpTable(
                std::ptr::null_mut(),
                &mut bytes,
                0,
                AF_INET as u32,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        };
        if bytes < 4 || bytes > 4 * 1024 * 1024 {
            return Err("endpoint owner unavailable".into());
        }
        // Las estructuras de tablas de Windows exigen alineación a u32.
        let mut storage = vec![0u32; (bytes as usize + 3) / 4];
        let result = unsafe {
            GetExtendedTcpTable(
                storage.as_mut_ptr().cast(),
                &mut bytes,
                0,
                AF_INET as u32,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        };
        if result != 0 {
            return Err(format!("endpoint owner unavailable ({result})"));
        }
        let count = storage[0] as usize;
        let size = std::mem::size_of::<MIB_TCPROW_OWNER_PID>();
        if 4 + count.saturating_mul(size) > bytes as usize {
            return Err("invalid endpoint table".into());
        }
        let mut owners = Vec::new();
        for index in 0..count {
            let row = unsafe {
                std::ptr::read_unaligned(
                    (storage.as_ptr().cast::<u8>().add(4 + index * size))
                        .cast::<MIB_TCPROW_OWNER_PID>(),
                )
            };
            // El cliente siempre se conecta al loopback IPv4; los listeners wildcard también lo atienden.
            if u16::from_be(row.dwLocalPort as u16) == port
                && (row.dwLocalAddr == 0 || row.dwLocalAddr.to_ne_bytes() == [127, 0, 0, 1])
            {
                owners.push(row.dwOwningPid);
            }
        }
        owners.sort_unstable();
        owners.dedup();
        if owners.len() == 1 {
            Ok(owners[0])
        } else {
            Err("endpoint owner absent or ambiguous".into())
        }
    }
    #[cfg(not(windows))]
    {
        let _ = port;
        Err("endpoint identity unsupported".into())
    }
}
