//! Thin Windows shell: WebView2 window and Win32 Shell_NotifyIcon tray.
//! The bridge is the only supervisor; this file owns no process supervision.
#![cfg(windows)]

use std::env;

use webview2::{Controller, WebView};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::UI::Shell::{
    Shell_NotifyIconW, NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NOTIFYICONDATAW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, LoadIconW, RegisterClassW, TranslateMessage,
    IDI_APPLICATION, MSG, WM_APP, WM_CLOSE, WM_DESTROY, WNDCLASSW, WS_OVERLAPPEDWINDOW,
};

const DEFAULT_BRIDGE_URL: &str = "http://127.0.0.1:3742";
const TRAY_MESSAGE: u32 = WM_APP + 1;
const TRAY_OPEN: usize = 1;
const TRAY_QUIT: usize = 2;

fn bridge_url() -> String {
    env::var("ANTON_BRIDGE_URL")
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_BRIDGE_URL.to_string())
}

extern "system" fn window_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        TRAY_MESSAGE => match wparam.0 as usize {
            TRAY_OPEN => {
                unsafe { windows::Win32::UI::WindowsAndMessaging::ShowWindow(hwnd, 5) };
                LRESULT(0)
            }
            TRAY_QUIT => {
                unsafe { windows::Win32::UI::WindowsAndMessaging::PostQuitMessage(0) };
                LRESULT(0)
            }
            _ => LRESULT(0),
        },
        WM_CLOSE => {
            // Closing the window keeps the tray icon and the bridge running.
            unsafe { windows::Win32::UI::WindowsAndMessaging::ShowWindow(hwnd, 0) };
            LRESULT(0)
        }
        WM_DESTROY => {
            unsafe { windows::Win32::UI::WindowsAndMessaging::PostQuitMessage(0) };
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

fn install_tray(hwnd: HWND) -> Result<(), windows::core::Error> {
    let mut data = NOTIFYICONDATAW {
        cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: hwnd,
        uID: 1,
        uFlags: NIF_MESSAGE | NIF_ICON | NIF_TIP,
        uCallbackMessage: TRAY_MESSAGE,
        ..Default::default()
    };
    let tip: Vec<u16> = "Anton".encode_utf16().chain(std::iter::once(0)).collect();
    data.szTip[..tip.len()].copy_from_slice(&tip);
    data.hIcon = unsafe { LoadIconW(None, IDI_APPLICATION)? };
    unsafe { Shell_NotifyIconW(NIM_ADD, &data) }.ok()
}

fn main() -> windows::core::Result<()> {
    let class_name: Vec<u16> = "AntonShell\0".encode_utf16().collect();
    let window_name: Vec<u16> = "Anton\0".encode_utf16().collect();
    let wc = WNDCLASSW {
        lpfnWndProc: Some(window_proc),
        lpszClassName: PCWSTR(class_name.as_ptr()),
        hCursor: unsafe {
            windows::Win32::UI::WindowsAndMessaging::LoadCursorW(
                None,
                windows::Win32::UI::WindowsAndMessaging::IDC_ARROW,
            )?
        },
        ..Default::default()
    };
    unsafe { RegisterClassW(&wc) };
    let hwnd = unsafe {
        CreateWindowExW(
            Default::default(),
            PCWSTR(class_name.as_ptr()),
            PCWSTR(window_name.as_ptr()),
            WS_OVERLAPPEDWINDOW,
            100,
            100,
            1280,
            820,
            None,
            None,
            None,
            None,
        )?
    };
    install_tray(hwnd)?;

    let controller = Controller::new(hwnd, None)?;
    let webview = WebView::new(controller, None)?;
    webview.navigate(bridge_url().as_str())?;

    let mut msg = MSG::default();
    while unsafe { windows::Win32::UI::WindowsAndMessaging::GetMessageW(&mut msg, None, 0, 0) }
        .into()
    {
        unsafe {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    Ok(())
}
