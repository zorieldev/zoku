use std::f32::consts::PI;
use std::sync::{
    atomic::{AtomicBool, AtomicU32, Ordering},
    Mutex,
};

use tauri::{
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    AppHandle, Manager, Runtime,
};

struct BaseTrayIcon {
    rgba: Vec<u8>,
    width: u32,
    height: u32,
    image: Image<'static>,
}

#[derive(Default)]
pub struct TrayBadgeState {
    base_icon: Mutex<Option<BaseTrayIcon>>,
    unread_count: AtomicU32,
    displayed_bucket: AtomicU32,
    overlay_dirty: AtomicBool,
}

impl TrayBadgeState {
    pub fn init_from_icon(&self, icon: &Image<'_>) {
        let width = icon.width();
        let height = icon.height();
        let rgba = icon.rgba().to_vec();
        let image = Image::new_owned(rgba.clone(), width, height);
        if let Ok(mut guard) = self.base_icon.lock() {
            *guard = Some(BaseTrayIcon {
                rgba,
                width,
                height,
                image,
            });
        }
    }
}

fn blend_pixel(dst: &mut [u8], src_r: u8, src_g: u8, src_b: u8, src_alpha: f32) {
    let a = src_alpha.clamp(0.0, 1.0);
    if a <= 0.0 {
        return;
    }
    let da = (dst[3] as f32) / 255.0;
    let out_a = a + da * (1.0 - a);
    if out_a <= 0.0 {
        return;
    }
    let blend = |dst_c: u8, src_c: u8| -> u8 {
        let num = (src_c as f32) * a + (dst_c as f32) * da * (1.0 - a);
        (num / out_a).round().clamp(0.0, 255.0) as u8
    };
    dst[0] = blend(dst[0], src_r);
    dst[1] = blend(dst[1], src_g);
    dst[2] = blend(dst[2], src_b);
    dst[3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
}

fn sd_segment(px: f32, py: f32, ax: f32, ay: f32, bx: f32, by: f32) -> f32 {
    let pax = px - ax;
    let pay = py - ay;
    let bax = bx - ax;
    let bay = by - ay;
    let denom = bax * bax + bay * bay;
    let h = if denom <= 1e-6 {
        0.0
    } else {
        ((pax * bax + pay * bay) / denom).clamp(0.0, 1.0)
    };
    (pax - bax * h).hypot(pay - bay * h)
}

fn sd_arc(px: f32, py: f32, cx: f32, cy: f32, rad: f32, a0: f32, a1: f32) -> f32 {
    let dx = px - cx;
    let dy = py - cy;
    let mid = 0.5 * (a0 + a1);
    let half = 0.5 * (a1 - a0);
    let (sm, cm) = mid.sin_cos();
    let lx = dx * cm + dy * sm;
    let ly = (-dx * sm + dy * cm).abs();
    let (sh, ch) = half.sin_cos();
    if ly.atan2(lx) <= half {
        (dx.hypot(dy) - rad).abs()
    } else {
        (lx - rad * ch).hypot(ly - rad * sh)
    }
}

fn sd_rounded_rect(x: f32, y: f32, rx: f32, ry: f32, rw: f32, rh: f32, radius: f32) -> f32 {
    let half_w = rw * 0.5;
    let half_h = rh * 0.5;
    let cx = rx + half_w;
    let cy = ry + half_h;
    let r = radius.min(half_w).min(half_h);
    let qx = (x - cx).abs() - (half_w - r);
    let qy = (y - cy).abs() - (half_h - r);
    let out_dist = (qx.max(0.0).powi(2) + qy.max(0.0).powi(2)).sqrt();
    let in_dist = qx.max(qy).min(0.0);
    out_dist + in_dist - r
}

fn sd_glyph_norm(ch: char, x: f32, y: f32) -> f32 {
    match ch {
        '0' => sd_rounded_rect(x, y, -0.27, -0.50, 0.54, 1.00, 0.27).abs(),
        '1' => sd_segment(x, y, 0.04, -0.50, 0.04, 0.50)
            .min(sd_segment(x, y, 0.04, -0.50, -0.17, -0.31)),
        '2' => sd_arc(x, y, 0.0, -0.24, 0.26, -0.88 * PI, 0.22 * PI)
            .min(sd_segment(x, y, 0.200, -0.074, -0.26, 0.50))
            .min(sd_segment(x, y, -0.26, 0.50, 0.27, 0.50)),
        '3' => sd_arc(x, y, 0.0, -0.26, 0.24, -0.82 * PI, 0.50 * PI)
            .min(sd_segment(x, y, -0.07, -0.02, 0.0, -0.02))
            .min(sd_arc(x, y, 0.0, 0.24, 0.26, -0.50 * PI, 0.85 * PI)),
        '4' => sd_segment(x, y, 0.13, -0.50, 0.13, 0.50)
            .min(sd_segment(x, y, 0.10, -0.50, -0.27, 0.18))
            .min(sd_segment(x, y, -0.27, 0.18, 0.27, 0.18)),
        '5' => sd_segment(x, y, 0.22, -0.50, -0.18, -0.50)
            .min(sd_segment(x, y, -0.18, -0.50, -0.201, 0.016))
            .min(sd_arc(x, y, -0.01, 0.22, 0.28, -0.74 * PI, 0.84 * PI)),
        '6' => (x.hypot(y - 0.23) - 0.27)
            .abs()
            .min(sd_segment(x, y, -0.23, 0.085, 0.08, -0.50)),
        '7' => sd_segment(x, y, -0.25, -0.50, 0.25, -0.50)
            .min(sd_segment(x, y, 0.25, -0.50, -0.10, 0.50)),
        '8' => (x.hypot(y + 0.26) - 0.24)
            .abs()
            .min((x.hypot(y - 0.24) - 0.26).abs()),
        '9' => (x.hypot(y + 0.23) - 0.27)
            .abs()
            .min(sd_segment(x, y, 0.23, -0.085, -0.08, 0.50)),
        '+' => sd_segment(x, y, -0.22, 0.0, 0.22, 0.0)
            .min(sd_segment(x, y, 0.0, -0.22, 0.0, 0.22)),
        _ => f32::INFINITY,
    }
}

fn is_inside_label(
    sample_x: f32,
    sample_y: f32,
    count: u32,
    center_x: f32,
    center_y: f32,
    h_norm: f32,
    stroke_r: f32,
) -> bool {
    let ny = (sample_y - center_y) / h_norm;
    if count >= 10 {
        let nx9 = (sample_x - (center_x - 0.449 * h_norm)) / h_norm;
        if sd_glyph_norm('9', nx9, ny) <= stroke_r {
            return true;
        }
        let nxp = (sample_x - (center_x + 0.499 * h_norm)) / h_norm;
        sd_glyph_norm('+', nxp, ny) <= stroke_r
    } else if let Some(digit) = char::from_digit(count, 10) {
        let nx = (sample_x - center_x) / h_norm;
        sd_glyph_norm(digit, nx, ny) <= stroke_r
    } else {
        false
    }
}

pub(crate) const TASKBAR_OVERLAY_SIZE: u32 = 32;

pub(crate) fn compose_tray_dot_rgba(rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    let Some(expected_len) = width
        .checked_mul(height)
        .and_then(|pixels| pixels.checked_mul(4))
        .map(|len| len as usize)
    else {
        return rgba.to_vec();
    };
    if width == 0 || height == 0 || rgba.len() != expected_len {
        return rgba.to_vec();
    }

    let scale = (width.min(height) as f32 / 32.0).max(0.5);
    let radius = 5.0 * scale;
    let cx = (width as f32) - radius - 0.5 * scale;
    let cy = (height as f32) - radius - 0.5 * scale;
    let cutout_r = radius + (1.5 * scale).max(1.0);

    let x_start = ((cx - cutout_r).floor().max(0.0)) as u32;
    let y_start = ((cy - cutout_r).floor().max(0.0)) as u32;
    let x_end = ((cx + cutout_r).ceil().min(width as f32)) as u32;
    let y_end = ((cy + cutout_r).ceil().min(height as f32)) as u32;

    let mut out = rgba.to_vec();
    const SUBPIXELS: [f32; 4] = [0.125, 0.375, 0.625, 0.875];
    let top_y = cy - radius;
    let diam = radius * 2.0;

    for y in y_start..y_end {
        let grad_t = ((y as f32 + 0.5 - top_y) / diam).clamp(0.0, 1.0);
        let dot_r = (74.0 + (22.0 - 74.0) * grad_t).round() as u8;
        let dot_g = (222.0 + (163.0 - 222.0) * grad_t).round() as u8;
        let dot_b = (128.0 + (74.0 - 128.0) * grad_t).round() as u8;

        for x in x_start..x_end {
            let mut cutout_hits = 0u32;
            let mut dot_hits = 0u32;
            for sy in SUBPIXELS {
                let dy = y as f32 + sy - cy;
                for sx in SUBPIXELS {
                    let dx = x as f32 + sx - cx;
                    let dist = dx.hypot(dy);
                    if dist <= cutout_r {
                        cutout_hits += 1;
                        if dist <= radius {
                            dot_hits += 1;
                        }
                    }
                }
            }
            if cutout_hits == 0 && dot_hits == 0 {
                continue;
            }
            let cutout_cov = (cutout_hits as f32) / 16.0;
            let dot_cov = (dot_hits as f32) / 16.0;
            let idx = ((y * width + x) * 4) as usize;

            out[idx + 3] = ((out[idx + 3] as f32) * (1.0 - cutout_cov))
                .round()
                .clamp(0.0, 255.0) as u8;

            if dot_cov > 0.0 {
                blend_pixel(&mut out[idx..idx + 4], dot_r, dot_g, dot_b, dot_cov);
            }
        }
    }

    out
}

pub(crate) fn compose_taskbar_overlay_rgba(count: u32) -> Option<Vec<u8>> {
    if count == 0 {
        return None;
    }

    let size = TASKBAR_OVERLAY_SIZE;
    let ((rx, ry, rw, rh, radius), h_norm) = if count >= 10 {
        ((0.5f32, 3.0f32, 31.0f32, 26.0f32, 12.0f32), 11.0f32)
    } else {
        ((1.0f32, 1.0f32, 30.0f32, 30.0f32, 15.0f32), 13.0f32)
    };
    let center_x = (size as f32) * 0.5;
    let center_y = (size as f32) * 0.5;
    let stroke_r = 0.135;

    let mut out = vec![0u8; (size * size * 4) as usize];
    const SUBPIXELS: [f32; 4] = [0.125, 0.375, 0.625, 0.875];

    for y in 0..size {
        let grad_t = ((y as f32 + 0.5 - ry) / rh).clamp(0.0, 1.0);
        let pill_r = (74.0 + (22.0 - 74.0) * grad_t).round() as u8;
        let pill_g = (222.0 + (163.0 - 222.0) * grad_t).round() as u8;
        let pill_b = (128.0 + (74.0 - 128.0) * grad_t).round() as u8;

        for x in 0..size {
            let mut pill_hits = 0u32;
            let mut glyph_hits = 0u32;
            for sy in SUBPIXELS {
                let sample_y = y as f32 + sy;
                for sx in SUBPIXELS {
                    let sample_x = x as f32 + sx;
                    if sd_rounded_rect(sample_x, sample_y, rx, ry, rw, rh, radius) <= 0.0 {
                        pill_hits += 1;
                        if is_inside_label(
                            sample_x, sample_y, count, center_x, center_y, h_norm, stroke_r,
                        ) {
                            glyph_hits += 1;
                        }
                    }
                }
            }

            if pill_hits == 0 {
                continue;
            }

            let idx = ((y * size + x) * 4) as usize;
            blend_pixel(
                &mut out[idx..idx + 4],
                pill_r,
                pill_g,
                pill_b,
                (pill_hits as f32) / 16.0,
            );
            if glyph_hits > 0 {
                blend_pixel(&mut out[idx..idx + 4], 10, 6, 6, (glyph_hits as f32) / 16.0);
            }
        }
    }

    Some(out)
}

#[cfg(target_os = "windows")]
fn apply_taskbar_overlay<R: Runtime>(app: &AppHandle<R>, bucket: u32) {
    if let Some(window) = app.get_webview_window("main") {
        let overlay = compose_taskbar_overlay_rgba(bucket)
            .map(|rgba| Image::new_owned(rgba, TASKBAR_OVERLAY_SIZE, TASKBAR_OVERLAY_SIZE));
        let _ = window.set_overlay_icon(overlay);
    }
}

#[cfg(not(target_os = "windows"))]
fn apply_taskbar_overlay<R: Runtime>(app: &AppHandle<R>, bucket: u32) {
    let _ = (app, bucket);
}

pub fn sync_taskbar_overlay<R: Runtime>(app: &AppHandle<R>) {
    let bucket = app
        .state::<TrayBadgeState>()
        .unread_count
        .load(Ordering::SeqCst)
        .min(10);
    apply_taskbar_overlay(app, bucket);
}

pub fn mark_taskbar_overlay_dirty<R: Runtime>(app: &AppHandle<R>) {
    app.state::<TrayBadgeState>()
        .overlay_dirty
        .store(true, Ordering::SeqCst);
}

pub fn sync_taskbar_overlay_if_dirty<R: Runtime>(app: &AppHandle<R>) {
    if app
        .state::<TrayBadgeState>()
        .overlay_dirty
        .swap(false, Ordering::SeqCst)
    {
        sync_taskbar_overlay(app);
    }
}

pub fn schedule_taskbar_overlay_sync<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<TrayBadgeState>();
    let has_unread = state.unread_count.load(Ordering::SeqCst) > 0;
    state.overlay_dirty.store(has_unread, Ordering::SeqCst);
    sync_taskbar_overlay(app);
    if !has_unread {
        return;
    }

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        for delay_ms in [150u64, 500u64] {
            tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
            let Some(window) = handle.get_webview_window("main") else {
                return;
            };
            if !window.is_visible().unwrap_or(false) {
                return;
            }
            if handle
                .state::<TrayBadgeState>()
                .unread_count
                .load(Ordering::SeqCst)
                == 0
            {
                return;
            }
            sync_taskbar_overlay(&handle);
        }
    });
}

pub fn tray_tooltip(lang: &str, unread_count: u32) -> String {
    if unread_count == 0 {
        return "Zoku".to_string();
    }
    if lang.eq_ignore_ascii_case("en") {
        if unread_count == 1 {
            "Zoku — 1 unread notification".to_string()
        } else {
            format!("Zoku — {unread_count} unread notifications")
        }
    } else if unread_count == 1 {
        "Zoku — 1 notificación sin leer".to_string()
    } else {
        format!("Zoku — {unread_count} notificaciones sin leer")
    }
}

pub fn apply_tray_badge<R: Runtime>(
    app: &AppHandle<R>,
    unread_count: u32,
    lang: &str,
) -> tauri::Result<()> {
    let badge_state = app.state::<TrayBadgeState>();
    badge_state.unread_count.store(unread_count, Ordering::SeqCst);
    let bucket = unread_count.min(10);
    let prev_bucket = badge_state.displayed_bucket.swap(bucket, Ordering::SeqCst);

    let prev_has_unread = prev_bucket > 0;
    let has_unread = bucket > 0;

    if let Some(tray) = app.tray_by_id("main-tray") {
        if prev_has_unread != has_unread {
            let next_icon = badge_state.base_icon.lock().ok().and_then(|guard| {
                guard.as_ref().map(|base| {
                    if !has_unread {
                        base.image.clone()
                    } else {
                        let badged_rgba = compose_tray_dot_rgba(&base.rgba, base.width, base.height);
                        Image::new_owned(badged_rgba, base.width, base.height)
                    }
                })
            });
            if let Some(icon) = next_icon {
                tray.set_icon(Some(icon))?;
            }
        }
        tray.set_tooltip(Some(tray_tooltip(lang, unread_count)))?;
    }
    if prev_bucket != bucket {
        let is_visible = app
            .get_webview_window("main")
            .and_then(|window| window.is_visible().ok())
            .unwrap_or(false);
        if is_visible {
            apply_taskbar_overlay(app, bucket);
        } else {
            badge_state.overlay_dirty.store(bucket > 0, Ordering::SeqCst);
        }
    }
    Ok(())
}

pub fn refresh_tray_tooltip<R: Runtime>(app: &AppHandle<R>, lang: &str) -> tauri::Result<()> {
    let unread_count = app.state::<TrayBadgeState>().unread_count.load(Ordering::SeqCst);
    if let Some(tray) = app.tray_by_id("main-tray") {
        tray.set_tooltip(Some(tray_tooltip(lang, unread_count)))?;
    }
    Ok(())
}

#[tauri::command]
pub fn set_tray_unread_count(
    app: AppHandle,
    count: u32,
    language: Option<String>,
) -> Result<(), String> {
    let lang = language
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| crate::app_store::ui_language(&app));
    apply_tray_badge(&app, count, &lang).map_err(|error| error.to_string())
}

pub fn tray_labels(lang: &str) -> (&'static str, &'static str, &'static str) {
    if lang.eq_ignore_ascii_case("en") {
        ("Open Zoku", "Open anime folder", "Quit")
    } else {
        ("Abrir Zoku", "Abrir carpeta de animes", "Salir")
    }
}

pub fn build_tray_menu<R: Runtime>(app: &AppHandle<R>, lang: &str) -> tauri::Result<Menu<R>> {
    let menu = Menu::new(app)?;
    let (open_label, open_folder_label, quit_label) = tray_labels(lang);

    let open_item = MenuItem::with_id(app, "tray_open", open_label, true, None::<&str>)?;
    menu.append(&open_item)?;

    let open_folder_item = MenuItem::with_id(
        app,
        "tray_open_folder",
        open_folder_label,
        true,
        None::<&str>,
    )?;
    menu.append(&open_folder_item)?;

    let sep = PredefinedMenuItem::separator(app)?;
    menu.append(&sep)?;

    let quit_item = MenuItem::with_id(app, "tray_quit", quit_label, true, None::<&str>)?;
    menu.append(&quit_item)?;

    Ok(menu)
}

#[cfg(test)]
mod tests {
    use super::{
        compose_taskbar_overlay_rgba, compose_tray_dot_rgba, tray_labels, tray_tooltip,
        TASKBAR_OVERLAY_SIZE,
    };

    #[test]
    fn returns_localized_tray_labels() {
        assert_eq!(
            tray_labels("es"),
            ("Abrir Zoku", "Abrir carpeta de animes", "Salir")
        );
        assert_eq!(
            tray_labels("en"),
            ("Open Zoku", "Open anime folder", "Quit")
        );
        assert_eq!(
            tray_labels("EN"),
            ("Open Zoku", "Open anime folder", "Quit")
        );
        assert_eq!(
            tray_labels("unknown"),
            ("Abrir Zoku", "Abrir carpeta de animes", "Salir")
        );
    }

    #[test]
    fn formats_localized_tray_tooltips() {
        assert_eq!(tray_tooltip("es", 0), "Zoku");
        assert_eq!(tray_tooltip("en", 0), "Zoku");
        assert_eq!(tray_tooltip("es", 1), "Zoku — 1 notificación sin leer");
        assert_eq!(tray_tooltip("es", 4), "Zoku — 4 notificaciones sin leer");
        assert_eq!(tray_tooltip("en", 1), "Zoku — 1 unread notification");
        assert_eq!(tray_tooltip("en", 3), "Zoku — 3 unread notifications");
    }

    #[test]
    fn paints_borderless_emerald_dot_on_tray_icon() {
        let base = [20u8, 20, 20, 255].repeat(32 * 32);
        let badged = compose_tray_dot_rgba(&base, 32, 32);
        assert_eq!(badged.len(), base.len());

        // Full-size logo corners remain untouched dark opaque base
        let tl_idx = (2 * 32 + 2) * 4;
        assert_eq!(&badged[tl_idx..tl_idx + 4], &[20, 20, 20, 255]);
        let tr_idx = (2 * 32 + 30) * 4;
        assert_eq!(&badged[tr_idx..tr_idx + 4], &[20, 20, 20, 255]);

        // Center of dot (26, 26) is pure emerald (no number ink inside)
        let dot_idx = (26 * 32 + 26) * 4;
        assert!(badged[dot_idx] < 90);
        assert!(badged[dot_idx + 1] > 160);
        assert_eq!(badged[dot_idx + 3], 255);

        // Transparent cutout halo separating dot from logo at (20, 26) (no black border)
        assert_eq!(badged[(26 * 32 + 20) * 4 + 3], 0);

        // Invalid dimensions/buffer returns untouched copy safely
        assert_eq!(compose_tray_dot_rgba(&[1, 2, 3], 32, 32), vec![1, 2, 3]);
    }

    #[test]
    fn renders_standalone_taskbar_overlay_badge() {
        assert!(compose_taskbar_overlay_rgba(0).is_none());

        let expected_len = (TASKBAR_OVERLAY_SIZE * TASKBAR_OVERLAY_SIZE * 4) as usize;

        let single1 = compose_taskbar_overlay_rgba(1).expect("digit 1 overlay");
        assert_eq!(single1.len(), expected_len);
        // Transparent outer corner (0, 0)
        assert_eq!(single1[3], 0);
        // Borderless top emerald edge at (16, 2): no black border
        let top_idx = (2 * 32 + 16) * 4;
        assert!(single1[top_idx] < 90);
        assert!(single1[top_idx + 1] > 160);
        assert_eq!(single1[top_idx + 3], 255);
        // Clean emerald padding above (16, 5) and below (16, 26)
        for &(px, py) in &[(16usize, 5usize), (16, 26)] {
            let idx = (py * 32 + px) * 4;
            assert!(single1[idx] < 90);
            assert!(single1[idx + 1] > 160);
            assert_eq!(single1[idx + 3], 255);
        }
        // Optically centered '1' stem at (16, 16): #0A0606
        let stem_idx = (16 * 32 + 16) * 4;
        assert_eq!(&single1[stem_idx..stem_idx + 4], &[10, 6, 6, 255]);

        let single3 = compose_taskbar_overlay_rgba(3).expect("digit 3 overlay");
        assert_eq!(single3.len(), expected_len);
        // Emerald fill to the left of centered '3' at (5, 16)
        let fill_idx = (16 * 32 + 5) * 4;
        assert!(single3[fill_idx] < 90);
        assert!(single3[fill_idx + 1] > 160);
        assert_eq!(single3[fill_idx + 3], 255);
        // Centered '3' upper bowl at (16, 10): #0A0606
        let three_idx = (10 * 32 + 16) * 4;
        assert_eq!(&single3[three_idx..three_idx + 4], &[10, 6, 6, 255]);

        let multi = compose_taskbar_overlay_rgba(12).expect("9+ overlay");
        assert_eq!(multi.len(), expected_len);
        // Transparent outer corner outside capsule (0, 0)
        assert_eq!(multi[3], 0);
        // Emerald capsule padding at (3, 16)
        let cap_idx = (16 * 32 + 3) * 4;
        assert!(multi[cap_idx] < 90);
        assert!(multi[cap_idx + 1] > 160);
        assert_eq!(multi[cap_idx + 3], 255);
        // Top loop of '9' at (11, 11) and center of '+' at (21, 16): #0A0606
        let nine_idx = (11 * 32 + 11) * 4;
        assert_eq!(&multi[nine_idx..nine_idx + 4], &[10, 6, 6, 255]);
        let plus_idx = (16 * 32 + 21) * 4;
        assert_eq!(&multi[plus_idx..plus_idx + 4], &[10, 6, 6, 255]);

        for count in 1..=10 {
            let buf = compose_taskbar_overlay_rgba(count).expect("valid count overlay");
            assert_eq!(buf.len(), expected_len);
            let mut has_emerald = false;
            let mut has_ink = false;
            for py in 4..28 {
                for px in 4..28 {
                    let idx = (py * 32 + px) * 4;
                    let pixel = &buf[idx..idx + 4];
                    if pixel[0] < 90 && pixel[1] > 160 && pixel[3] == 255 {
                        has_emerald = true;
                    }
                    if pixel == [10, 6, 6, 255] {
                        has_ink = true;
                    }
                }
            }
            assert!(has_emerald, "missing emerald fill for count {count}");
            assert!(has_ink, "missing glyph ink for count {count}");
        }
    }
}
