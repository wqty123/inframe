fn main() {
    let hwnd: isize = std::env::args()
        .nth(1)
        .and_then(|v| v.parse().ok())
        .unwrap_or(2098422);
    println!(
        "hwnd={hwnd} result={:?}",
        win_layer1::scroll::query_scroll_state(hwnd)
    );
}
