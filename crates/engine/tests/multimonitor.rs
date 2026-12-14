//! Multi-monitor input on realistic Windows layouts, platform independent: the `SendInput`
//! absolute mapping over the virtual desktop (`MOUSEEVENTF_VIRTUALDESK`) is round-tripped through
//! Windows' own inverse (`origin + floor(n * size / 65536)`) for every edge pixel of every monitor,
//! and recorded (normalized, display-relative) points are replayed through the engine onto the
//! same physical pixel. Coordinates are physical pixels, as a per-monitor-DPI-aware (v2) process
//! sees them, so 150 % monitors simply have more pixels.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::cast_possible_truncation, clippy::cast_precision_loss)]

mod common;

use autoflow_engine::display::{absolute_to_pixel, keep_on_display, on_display, virtual_bounds, virtual_desk_absolute, DisplayInfo};
use autoflow_engine::engine::{InputAction, RunOptions};
use autoflow_engine::schema::Rect;
use autoflow_engine::{MockBackend, Platform, RunStatus};
use common::{approve_risk, mk_with, run_with};
use serde_json::json;

fn d(id: &str, primary: bool, x: i32, y: i32, w: i32, h: i32, scale: f64) -> DisplayInfo {
    DisplayInfo::new(id, primary, Rect { x: f64::from(x), y: f64::from(y), w: f64::from(w), h: f64::from(h) }, scale)
}

/// (name, monitors) in physical virtual-desktop pixels.
fn layouts() -> Vec<(&'static str, Vec<DisplayInfo>)> {
    vec![
        // 1920x1080 @100 % primary, 2560x1440 @150 % up-left of it (negative origin on both axes).
        ("left-above", vec![d(r"\\.\DISPLAY1", true, 0, 0, 1920, 1080, 1.0), d(r"\\.\DISPLAY2", false, -2560, -200, 2560, 1440, 1.5)]),
        // 4K @150 % primary with a 1080p monitor to its right.
        ("4k-right", vec![d(r"\\.\DISPLAY1", true, 0, 0, 3840, 2160, 1.5), d(r"\\.\DISPLAY2", false, 3840, 0, 1920, 1080, 1.0)]),
        // Laptop below a 1440p monitor (vertical stacking, offset left).
        ("stacked", vec![d(r"\\.\DISPLAY1", true, 0, 0, 1920, 1200, 1.5), d(r"\\.\DISPLAY2", false, -320, -1440, 2560, 1440, 1.0)]),
        // Portrait left, 1440p primary, 1080p @125 % right and lower: a non-rectangular desktop.
        (
            "three",
            vec![
                d(r"\\.\DISPLAY3", false, -1080, -420, 1080, 1920, 1.0),
                d(r"\\.\DISPLAY1", true, 0, 0, 2560, 1440, 1.0),
                d(r"\\.\DISPLAY2", false, 2560, 360, 1920, 1080, 1.25),
            ],
        ),
        // Two 4K monitors side by side left of the primary: a 9600 px wide desktop.
        (
            "wide",
            vec![
                d(r"\\.\DISPLAY1", true, 0, 0, 1920, 1080, 1.0),
                d(r"\\.\DISPLAY2", false, -7680, 0, 3840, 2160, 1.5),
                d(r"\\.\DISPLAY3", false, -3840, 0, 3840, 2160, 1.5),
            ],
        ),
    ]
}

fn ints(r: &Rect) -> (i32, i32, i32, i32) {
    (r.x as i32, r.y as i32, r.w as i32, r.h as i32)
}

/// Every pixel on the outline of a display.
fn edge_pixels(b: &Rect) -> Vec<(i32, i32)> {
    let (x, y, w, h) = ints(b);
    let mut out = Vec::new();
    for i in 0..w {
        out.push((x + i, y));
        out.push((x + i, y + h - 1));
    }
    for j in 1..h - 1 {
        out.push((x, y + j));
        out.push((x + w - 1, y + j));
    }
    out
}

/// Where Windows puts the pointer for a `MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK` move to
/// the absolute coordinates AutoFlow computes for `(x, y)`.
fn windows_lands(desk: (i32, i32, i32, i32), x: i32, y: i32) -> (i64, i64) {
    let (ax, ay) = virtual_desk_absolute(desk, x, y);
    assert!((0..=65535).contains(&ax) && (0..=65535).contains(&ay));
    (absolute_to_pixel(ax, i64::from(desk.0), i64::from(desk.2)), absolute_to_pixel(ay, i64::from(desk.1), i64::from(desk.3)))
}

#[test]
fn virtual_desktop_is_the_bounding_box_of_every_monitor() {
    let l = layouts();
    let v = |name: &str| ints(&virtual_bounds(&l.iter().find(|(n, _)| *n == name).unwrap().1).unwrap());
    assert_eq!(v("left-above"), (-2560, -200, 4480, 1440));
    assert_eq!(v("4k-right"), (0, 0, 5760, 2160));
    assert_eq!(v("stacked"), (-320, -1440, 2560, 2640));
    assert_eq!(v("three"), (-1080, -420, 5560, 1920));
    assert_eq!(v("wide"), (-7680, 0, 9600, 2160));
    assert!(virtual_bounds(&[]).is_none());
}

#[test]
fn absolute_send_input_lands_on_every_edge_pixel_of_every_monitor() {
    for (name, list) in layouts() {
        let desk = ints(&virtual_bounds(&list).unwrap());
        for m in &list {
            for (x, y) in edge_pixels(&m.bounds) {
                let got = windows_lands(desk, x, y);
                assert_eq!(got, (i64::from(x), i64::from(y)), "{name} {}: ({x}, {y})", m.id);
                // …and therefore on the same monitor, never the neighbour.
                assert!(on_display(&m.bounds, got.0 as f64, got.1 as f64));
            }
        }
    }
}

#[test]
fn absolute_send_input_lands_on_every_column_and_row_of_the_virtual_desktop() {
    for (name, list) in layouts() {
        let (l, t, w, h) = ints(&virtual_bounds(&list).unwrap());
        for x in l..l + w {
            assert_eq!(windows_lands((l, t, w, h), x, t).0, i64::from(x), "{name} column {x}");
        }
        for y in t..t + h {
            assert_eq!(windows_lands((l, t, w, h), l, y).1, i64::from(y), "{name} row {y}");
        }
    }
}

#[test]
fn primary_sized_mapping_would_miss_the_other_monitors() {
    // Regression guard for the classic bug: normalizing over the primary monitor (no VIRTUALDESK)
    // instead of the virtual desktop. With a monitor left of the primary every point is off.
    let list = &layouts()[0].1;
    let desk = ints(&virtual_bounds(list).unwrap());
    let primary_only = (0, 0, 1920, 1080);
    let (ax, _) = virtual_desk_absolute(primary_only, 100, 100);
    assert_ne!(absolute_to_pixel(ax, i64::from(desk.0), i64::from(desk.2)), 100);
    assert_eq!(windows_lands(desk, 100, 100), (100, 100));
}

#[test]
fn far_off_points_clamp_to_the_desktop_edges_without_overflow() {
    let desk = (-7680, 0, 9600, 2160);
    assert_eq!(virtual_desk_absolute(desk, i32::MIN, i32::MIN), (0, 0));
    assert_eq!(virtual_desk_absolute(desk, i32::MAX, i32::MAX), (65535, 65535));
}

/// `+(v).toFixed(4)` as the web recorder stores normalized coordinates (half away from zero).
fn to_fixed4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

#[test]
fn recorded_edge_pixels_replay_through_the_engine_onto_the_same_pixel() {
    for (name, list) in layouts() {
        for m in &list {
            let (bx, by, bw, bh) = ints(&m.bounds);
            // Corners plus a sample of each edge (the TS suite covers every edge pixel exhaustively).
            let pixels: Vec<(i32, i32)> = edge_pixels(&m.bounds)
                .into_iter()
                .step_by(97)
                .chain([(bx, by), (bx + bw - 1, by), (bx, by + bh - 1), (bx + bw - 1, by + bh - 1)])
                .collect();
            let steps: Vec<_> = pixels
                .iter()
                .enumerate()
                .map(|(i, (x, y))| {
                    json!({ "id": format!("c{i}"), "type": "click", "target": {
                        "kind": "point", "space": "normalized", "display": m.id,
                        "x": to_fixed4(f64::from(x - bx) / f64::from(bw)), "y": to_fixed4(f64::from(y - by) / f64::from(bh)) } })
                })
                .collect();
            let flow = mk_with(json!(steps), json!({ "onMissingDisplay": "fail" }));
            let ran = run_with(flow, MockBackend::new(Platform::Windows).with_displays(list.clone()), approve_risk());
            assert_eq!(ran.result.status, RunStatus::Completed, "{name} {}: {:?}", m.id, ran.result.error);
            let st = ran.mock.lock();
            let clicked: Vec<(i64, i64)> =
                st.effects.iter().filter(|e| matches!(e.action, InputAction::Click { .. })).map(|e| e.points[0]).collect();
            let want: Vec<(i64, i64)> = pixels.iter().map(|(x, y)| (i64::from(*x), i64::from(*y))).collect();
            assert_eq!(clicked, want, "{name} {}", m.id);
            // The pixels the engine hands to the backend are hit exactly by SendInput as well.
            let desk = ints(&virtual_bounds(&list).unwrap());
            for (x, y) in &clicked {
                assert_eq!(windows_lands(desk, *x as i32, *y as i32), (*x, *y));
            }
        }
    }
}

#[test]
fn drag_and_scroll_across_a_monitor_boundary() {
    let list = layouts()[0].1.clone();
    let flow = mk_with(
        json!([
            { "id": "d", "type": "drag", "durationMs": 200,
              "from": { "kind": "point", "x": 2559, "y": 700, "space": "display", "display": r"\\.\DISPLAY2" },
              "to": { "kind": "point", "x": 0, "y": 500, "space": "display", "display": "primary" } },
            { "id": "s", "type": "scroll", "dx": 0, "dy": 240, "target": { "kind": "point", "x": 0.9996, "y": 0.9993, "space": "normalized", "display": "secondary" } }
        ]),
        json!({}),
    );
    let ran = run_with(flow, MockBackend::new(Platform::Windows).with_displays(list), approve_risk());
    assert_eq!(ran.result.status, RunStatus::Completed, "{:?}", ran.result.error);
    let st = ran.mock.lock();
    let pts: Vec<Vec<(i64, i64)>> = st.effects.iter().map(|e| e.points.clone()).collect();
    assert_eq!(pts, vec![vec![(-1, 500), (0, 500)], vec![(-1, 1239)]]);
}

#[test]
fn humanize_jitter_never_leaves_the_monitor_of_an_edge_click() {
    let list = layouts()[0].1.clone();
    for rnd in [0.0, 0.5, 0.9999] {
        let flow = mk_with(
            json!([
                { "id": "a", "type": "click", "target": { "kind": "point", "x": 2559, "y": 1439, "space": "display", "display": r"\\.\DISPLAY2" } },
                { "id": "b", "type": "click", "target": { "kind": "point", "x": 0, "y": 0, "space": "screen" } }
            ]),
            json!({ "humanize": { "offsetPx": 5, "delayMs": 0 } }),
        );
        let opts = RunOptions { random: Some(std::sync::Arc::new(move || rnd)), ..approve_risk() };
        let ran = run_with(flow, MockBackend::new(Platform::Windows).with_displays(list.clone()), opts);
        assert_eq!(ran.result.status, RunStatus::Completed, "{:?}", ran.result.error);
        let st = ran.mock.lock();
        let c: Vec<(i64, i64)> = st.effects.iter().map(|e| e.points[0]).collect();
        assert!(on_display(&list[1].bounds, c[0].0 as f64, c[0].1 as f64), "{c:?}");
        assert!(on_display(&list[0].bounds, c[1].0 as f64, c[1].1 as f64), "{c:?}");
        if rnd > 0.9 {
            assert_eq!(c, vec![(-1, 1239), (5, 5)]);
        } else if rnd == 0.0 {
            assert_eq!(c, vec![(-6, 1234), (0, 0)]);
        }
    }
    // The pure rule, shared with displays.ts and Displays.kt.
    assert_eq!(keep_on_display(&list, (-1.0, 500.0), (4.0, 505.0)), (-1.0, 505.0));
    assert_eq!(keep_on_display(&list, (0.0, 500.0), (-5.0, 495.0)), (0.0, 495.0));
    assert_eq!(keep_on_display(&list, (100.0, -100.0), (105.0, -95.0)), (105.0, -95.0));
}
