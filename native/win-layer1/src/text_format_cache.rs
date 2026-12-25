//! Shared multi-DPI DirectWrite text-format cache (issue #129 P1).
//!
//! Both overlay backends (`overlay_d2d` and `overlay_dcomp`) draw DirectWrite text
//! at the DPI of the monitor they currently target. Recreating an
//! `IDWriteTextFormat` on every paint is expensive, and keeping a single format
//! makes mixed-DPI desktops (1.0 / 1.25 / 1.5) reuse the wrong physical size.
//! This module owns one bounded LRU keyed by normalized DPI so both backends
//! share the same builder and cache semantics (Segoe UI with CJK fallback,
//! LEADING/NEAR typography) without duplicating the DWrite setup.

#![cfg(windows)]

use std::collections::HashMap;
use std::hash::Hash;

use windows::core::PCWSTR;
use windows::Win32::Graphics::DirectWrite::{
    DWRITE_FONT_STRETCH_NORMAL, DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_WEIGHT_NORMAL,
    DWRITE_PARAGRAPH_ALIGNMENT_NEAR, DWRITE_TEXT_ALIGNMENT_LEADING, IDWriteFactory,
    IDWriteTextFormat,
};

/// Number of per-DPI text formats kept alive; a desktop rarely has more than a
/// handful of active DPIs, so 16 is generous and bounds DWrite object lifetime.
pub(crate) const TEXT_FORMAT_CACHE_CAPACITY: usize = 16;

const BASE_FONT_SIZE: f32 = 13.0;
const DEFAULT_DPI: u32 = 96;
const MIN_DPI: i32 = 48;
const MAX_DPI: i32 = 480;

/// Monitor DPI quantized to the cache key. Failure or a bogus value falls back
/// to 96 DPI instead of poisoning the cache with a zero-size format.
pub(crate) fn normalize_dpi(dpi: i32) -> u32 {
    if dpi <= 0 {
        DEFAULT_DPI
    } else {
        dpi.clamp(MIN_DPI, MAX_DPI) as u32
    }
}

/// Cache key for a float DPI (`GetDpiForWindow` returns a UINT). Non-finite,
/// zero and negative values fall back to 96 DPI; rounding keeps 1.25 / 1.5
/// scaling (120 / 144 DPI) as distinct keys.
pub(crate) fn dpi_key(dpi: f32) -> u32 {
    if !dpi.is_finite() || dpi <= 0.0 {
        DEFAULT_DPI
    } else {
        normalize_dpi(dpi.round() as i32)
    }
}

/// Small bounded LRU shared by the text-format cache and the D2D bitmap cache.
/// Entries are keyed by identity; reads refresh recency so a hot entry is never
/// evicted by one-shot traffic.
pub(crate) struct LruCache<K, V> {
    capacity: usize,
    clock: u64,
    entries: HashMap<K, (u64, V)>,
}

impl<K: Eq + Hash + Clone, V: Clone> LruCache<K, V> {
    pub(crate) fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            clock: 0,
            entries: HashMap::new(),
        }
    }

    pub(crate) fn get(&mut self, key: &K) -> Option<V> {
        self.clock = self.clock.wrapping_add(1);
        let clock = self.clock;
        let entry = self.entries.get_mut(key)?;
        entry.0 = clock;
        Some(entry.1.clone())
    }

    pub(crate) fn insert(&mut self, key: K, value: V) {
        self.clock = self.clock.wrapping_add(1);
        if !self.entries.contains_key(&key) && self.entries.len() >= self.capacity {
            if let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, (stamp, _))| *stamp)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest);
            }
        }
        self.entries.insert(key, (self.clock, value));
    }

    pub(crate) fn clear(&mut self) {
        self.entries.clear();
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }
}

/// Build the shared overlay typography: Segoe UI at a DPI-scaled size with
/// platform CJK fallback, LEADING/NEAR anchored so annotation blocks read like
/// document text (issue #86/#102/#105).
pub(crate) fn build_text_format(factory: &IDWriteFactory, dpi: f32) -> Option<IDWriteTextFormat> {
    unsafe {
        let scale = (dpi / 96.0).clamp(0.75, 4.0);
        let format = factory
            .CreateTextFormat(
                PCWSTR::from_raw(wide("Segoe UI").as_ptr()),
                None,
                DWRITE_FONT_WEIGHT_NORMAL,
                DWRITE_FONT_STYLE_NORMAL,
                DWRITE_FONT_STRETCH_NORMAL,
                BASE_FONT_SIZE * scale,
                PCWSTR::from_raw(wide("zh-cn").as_ptr()),
            )
            .ok()?;
        let _ = format.SetTextAlignment(DWRITE_TEXT_ALIGNMENT_LEADING);
        let _ = format.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_NEAR);
        Some(format)
    }
}

/// Per-DPI `IDWriteTextFormat` LRU (issue #129 P1). Interior mutability lets
/// `&self` draw paths (D2D `paint`/`text`, DComp `text`) share the cache.
pub(crate) struct TextFormatCache {
    factory: IDWriteFactory,
    formats: std::cell::RefCell<LruCache<u32, IDWriteTextFormat>>,
}

impl TextFormatCache {
    pub(crate) fn new(factory: IDWriteFactory) -> Self {
        Self {
            factory,
            formats: std::cell::RefCell::new(LruCache::new(TEXT_FORMAT_CACHE_CAPACITY)),
        }
    }

    /// Cached format for a normalized DPI key, created on first use.
    pub(crate) fn format_for_key(&self, dpi_key: u32) -> Option<IDWriteTextFormat> {
        if let Some(format) = self.formats.borrow_mut().get(&dpi_key) {
            return Some(format);
        }
        let format = build_text_format(&self.factory, dpi_key as f32)?;
        self.formats.borrow_mut().insert(dpi_key, format.clone());
        Some(format)
    }

    /// Cached format for a float DPI (e.g. GetDpiForWindow).
    pub(crate) fn format_for_dpi(&self, dpi: f32) -> Option<IDWriteTextFormat> {
        self.format_for_key(dpi_key(dpi))
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_dpi_falls_back_and_clamps() {
        assert_eq!(normalize_dpi(0), 96);
        assert_eq!(normalize_dpi(-5), 96);
        assert_eq!(normalize_dpi(120), 120);
        assert_eq!(normalize_dpi(10_000), 480);
    }

    #[test]
    fn dpi_key_separates_mixed_monitor_scales() {
        assert_eq!(dpi_key(96.0), 96);
        assert_eq!(dpi_key(120.0), 120);
        assert_eq!(dpi_key(144.0), 144);
        assert_eq!(dpi_key(0.0), 96);
        assert_eq!(dpi_key(-1.0), 96);
        assert_eq!(dpi_key(f32::NAN), 96);
        assert_eq!(dpi_key(f32::INFINITY), 96);
        assert_ne!(dpi_key(120.0), dpi_key(144.0));
    }

    #[test]
    fn lru_cache_evicts_least_recently_used_entry() {
        let mut cache: LruCache<u32, u32> = LruCache::new(3);
        cache.insert(96, 1);
        cache.insert(120, 2);
        cache.insert(144, 3);
        assert_eq!(cache.get(&96), Some(1)); // refresh 96 -> 120 is now oldest
        cache.insert(168, 4); // evicts 120
        assert_eq!(cache.len(), 3);
        assert_eq!(cache.get(&120), None);
        assert_eq!(cache.get(&96), Some(1));
        assert_eq!(cache.get(&144), Some(3));
        assert_eq!(cache.get(&168), Some(4));
    }

    #[test]
    fn lru_cache_reinsert_refreshes_without_growing() {
        let mut cache: LruCache<u32, u32> = LruCache::new(2);
        cache.insert(96, 1);
        cache.insert(120, 2);
        cache.insert(96, 10); // hit update keeps len 2, refreshes 96
        cache.insert(144, 3); // evicts 120 (oldest)
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.get(&96), Some(10));
        assert_eq!(cache.get(&120), None);
        assert_eq!(cache.get(&144), Some(3));
    }

    #[test]
    fn lru_cache_capacity_is_at_least_one() {
        let mut cache: LruCache<u32, u32> = LruCache::new(0);
        cache.insert(96, 1);
        cache.insert(120, 2);
        assert_eq!(cache.len(), 1);
        assert_eq!(cache.get(&96), None);
        assert_eq!(cache.get(&120), Some(2));
    }

    #[test]
    fn text_format_cache_capacity_is_bounded() {
        assert!(TEXT_FORMAT_CACHE_CAPACITY >= 4);
        assert!(TEXT_FORMAT_CACHE_CAPACITY <= 64);
    }
}
