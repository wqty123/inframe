//! Shared multi-DPI / multi-style DirectWrite caches (issue #129 P1, proposal 34).
//!
//! Overlay backends (`overlay_d2d` and `overlay_dcomp`) draw DirectWrite text at
//! the DPI of the monitor they currently target. Recreating an
//! `IDWriteTextFormat` or a shaped `IDWriteTextLayout` on every paint is
//! expensive (mixed-DPI desktops 1.0 / 1.25 / 1.5, plus 60/120Hz full-frame
//! redraws). This module owns:
//!
//! * a bounded `IDWriteTextFormat` LRU keyed by the stack-allocated
//!   [`TextFormatKey`] (`dpi`, `size_tenths`, `weight`, `style`, `family_id`);
//! * a bounded `IDWriteTextLayout` LRU for static / committed / scrolling
//!   overlay text, keyed by `(format, text, box extents)`; the paint origin is
//!   deliberately not part of the key so moving or scrolling a text block
//!   reuses its shaped glyph run;
//! * an independent bounded candidate-width LRU (128 entries, text up to 256
//!   UTF-16 code units) for [`TextFormatCache::measure_text_width_px`], so
//!   60/120Hz candidate strips avoid rebuilding a measuring layout per frame
//!   without touching the static layout LRU; longer text is measured uncached;
//! * an uncached fast path for fast-growing streaming draft text and for text
//!   longer than [`TEXT_LAYOUT_MAX_TEXT_LEN`] UTF-16 code units, so one huge or
//!   churning entry cannot evict the hot static working set.
//!
//! Both backends share the same builder and cache semantics (Segoe UI with CJK
//! fallback, LEADING/NEAR typography) without duplicating the DWrite setup.

#![cfg(windows)]

use std::cell::RefCell;
use std::collections::HashMap;
use std::hash::Hash;
use std::rc::Rc;

use windows::core::{Interface, PCWSTR};
use windows::Win32::Graphics::DirectWrite::{
    DWRITE_LINE_SPACING_METHOD_UNIFORM, DWRITE_TEXT_ALIGNMENT_JUSTIFIED,
    DWRITE_FONT_STRETCH_NORMAL, DWRITE_FONT_STYLE, DWRITE_FONT_STYLE_ITALIC,
    DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_WEIGHT, DWRITE_FONT_WEIGHT_NORMAL,
    DWRITE_PARAGRAPH_ALIGNMENT_NEAR, DWRITE_TEXT_ALIGNMENT_LEADING, IDWriteFactory,
    DWRITE_TEXT_METRICS, DWRITE_TEXT_RANGE, IDWriteTextFormat, IDWriteTextLayout,
    IDWriteTextLayout1,
};

/// Number of styled text formats kept alive; a desktop rarely has more than a
/// handful of active DPIs/styles, so 16 is generous and bounds DWrite object
/// lifetime.
pub(crate) const TEXT_FORMAT_CACHE_CAPACITY: usize = 16;

/// Bounded number of shaped `IDWriteTextLayout`s kept alive for static text.
/// Small enough to bound GPU-side glyph-run memory, large enough for a screen
/// of committed annotations plus the quiz/label fragments of one card.
pub(crate) const TEXT_LAYOUT_CACHE_CAPACITY: usize = 64;

/// Static text up to this many UTF-16 code units may enter the layout LRU.
/// Longer text is shaped uncached; streaming draft text always bypasses.
pub(crate) const TEXT_LAYOUT_MAX_TEXT_LEN: usize = 512;

/// Bounded number of candidate-width measurements kept alive. Candidate text
/// can churn on every keystroke, so this LRU is independent of the static
/// `IDWriteTextLayout` cache and capped separately; 128 covers a full visible
/// candidate strip working set at 60/120Hz without unbounded growth.
pub(crate) const TEXT_WIDTH_CACHE_CAPACITY: usize = 128;

/// Candidate text up to this many UTF-16 code units may enter the width LRU.
/// Longer text is measured uncached so one huge label cannot evict the hot
/// candidate working set (or the static layout LRU).
pub(crate) const TEXT_WIDTH_MAX_TEXT_LEN: usize = 256;

const DEFAULT_DPI: u32 = 96;
const MIN_DPI: i32 = 48;
const MAX_DPI: i32 = 480;
/// 13.0 DIPs expressed in tenths of a pixel (the pre-proposal fixed size).
pub(crate) const DEFAULT_SIZE_TENTHS: u32 = 130;
pub(crate) const DEFAULT_WEIGHT: u32 = DWRITE_FONT_WEIGHT_NORMAL.0 as u32;
pub(crate) const DEFAULT_FONT_STYLE: u32 = DWRITE_FONT_STYLE_NORMAL.0 as u32;
pub(crate) const DEFAULT_FAMILY_ID: u16 = 0;
const MIN_SIZE_TENTHS: u32 = 10;
const MAX_SIZE_TENTHS: u32 = 640;
const MAX_WEIGHT: u32 = 999;
pub(crate) const DEFAULT_FAMILY_NAME: &str = "Segoe UI";

/// Canonical default text locale (host CSS defaults to :lang(en)). Existing
/// `TextFormatKey::for_dpi` continues to use family id 0 / this locale id 0.
pub(crate) const DEFAULT_TEXT_LOCALE: &str = "en-US";
pub(crate) const DEFAULT_LOCALE_ID: u16 = 0;

#[cfg(test)]
const EN_US_FONT_FALLBACKS: &[&str] = &[
    "Segoe UI",
    "Yu Gothic UI",
    "Meiryo",
    "Microsoft YaHei UI",
    "Microsoft JhengHei UI",
];
#[cfg(test)]
const JA_JP_FONT_FALLBACKS: &[&str] = &[
    "Yu Gothic UI",
    "Meiryo",
    "Segoe UI",
    "Microsoft YaHei UI",
    "Microsoft JhengHei UI",
];
#[cfg(test)]
const ZH_CN_FONT_FALLBACKS: &[&str] = &[
    "Microsoft YaHei UI",
    "Microsoft YaHei",
    "Segoe UI",
    "Yu Gothic UI",
    "Meiryo",
    "Microsoft JhengHei UI",
];
#[cfg(test)]
const ZH_TW_FONT_FALLBACKS: &[&str] = &[
    "Microsoft JhengHei UI",
    "Microsoft JhengHei",
    "Segoe UI",
    "Yu Gothic UI",
    "Meiryo",
    "Microsoft YaHei UI",
];

/// Supported offline text locales, normalized from BCP-47 tags.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum TextLocale {
    EnUs,
    JaJp,
    ZhCn,
    ZhTw,
}

impl TextLocale {
    /// Parse a known BCP-47 spelling (`ja-jp`, `zh_Hant_TW`, scripts/regions);
    /// unknown/blank tags return None so callers can fail open explicitly.
    pub(crate) fn parse_tag(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        let normalized = trimmed.replace('_', "-");
        let mut parts = normalized.split('-');
        let language = parts.next().unwrap_or("").to_ascii_lowercase();
        match language.as_str() {
            "ja" => Some(Self::JaJp),
            "en" => Some(Self::EnUs),
            "zh" => {
                let mut hant = false;
                let mut tw_region = false;
                for part in parts {
                    let lower = part.to_ascii_lowercase();
                    if lower == "hant" {
                        hant = true;
                    }
                    if matches!(lower.as_str(), "tw" | "hk" | "mo") {
                        tw_region = true;
                    }
                }
                if hant || tw_region {
                    Some(Self::ZhTw)
                } else {
                    Some(Self::ZhCn)
                }
            }
            _ => None,
        }
    }

    /// Normalize common BCP-47 spellings (`ja-jp`, `zh_Hant_TW`, scripts/regions).
    /// Invalid/unknown tags fail open to the neutral en-US profile.
    pub(crate) fn from_tag(tag: Option<&str>) -> Self {
        tag.and_then(Self::parse_tag).unwrap_or(Self::EnUs)
    }

    pub(crate) const fn id(self) -> u16 {
        match self {
            Self::EnUs => 0,
            Self::JaJp => 1,
            Self::ZhCn => 2,
            Self::ZhTw => 3,
        }
    }

    pub(crate) const fn from_id(id: u16) -> Self {
        match id {
            1 => Self::JaJp,
            2 => Self::ZhCn,
            3 => Self::ZhTw,
            _ => Self::EnUs,
        }
    }

    pub(crate) const fn bcp47(self) -> &'static str {
        match self {
            Self::EnUs => DEFAULT_TEXT_LOCALE,
            Self::JaJp => "ja-JP",
            Self::ZhCn => "zh-CN",
            Self::ZhTw => "zh-TW",
        }
    }

    /// Ordered Windows-native offline font fallback stack; primary is first.
    #[cfg(test)]
    pub(crate) const fn font_fallbacks(self) -> &'static [&'static str] {
        match self {
            Self::EnUs => EN_US_FONT_FALLBACKS,
            Self::JaJp => JA_JP_FONT_FALLBACKS,
            Self::ZhCn => ZH_CN_FONT_FALLBACKS,
            Self::ZhTw => ZH_TW_FONT_FALLBACKS,
        }
    }

    pub(crate) const fn primary_font(self) -> &'static str {
        match self {
            Self::EnUs => "Segoe UI",
            Self::JaJp => "Yu Gothic UI",
            Self::ZhCn => "Microsoft YaHei UI",
            Self::ZhTw => "Microsoft JhengHei UI",
        }
    }
}

/// Canonical BCP-47 locale string for cache/format metadata.
#[cfg(test)]
pub(crate) fn normalize_text_locale(tag: Option<&str>) -> &'static str {
    TextLocale::from_tag(tag).bcp47()
}

/// Canonical known BCP-47 locale, or None for missing/unknown/blank tags.
/// L0 metadata extraction uses this to fail open without turning an invalid
/// tag into a fabricated locale; `None` still maps to the default en-US key.
pub(crate) fn canonical_text_locale(tag: Option<&str>) -> Option<&'static str> {
    let raw = tag?;
    if raw.trim().is_empty() {
        return None;
    }
    TextLocale::parse_tag(raw).map(TextLocale::bcp47)
}

/// Ordered offline fallback stack for a target locale.
#[cfg(test)]
pub(crate) fn text_locale_font_fallbacks(tag: Option<&str>) -> &'static [&'static str] {
    TextLocale::from_tag(tag).font_fallbacks()
}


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

/// Half-pixel grid step for layout box extents.
pub(crate) const LAYOUT_EXTENT_STEP_PX: f32 = 0.5;

/// Quantize a positive finite layout box extent onto the 0.5px grid and
/// return it in half-pixels. Sub-pixel extent jitter during scroll/drag then
/// lands in the same bucket and keeps hitting the shaped layout LRU instead
/// of re-shaping on every frame. Tiny extents clamp to one half-pixel.
pub(crate) fn quantize_layout_extent(extent: f32) -> u32 {
    (extent * (1.0 / LAYOUT_EXTENT_STEP_PX)).round().clamp(1.0, u32::MAX as f32) as u32
}

/// Stack-allocated identity of one `IDWriteTextFormat` (proposal 34).
///
/// Replaces the old DPI-only `u32` key: two text blocks on the same monitor
/// can use different sizes, weights, styles or families and must never share
/// a DirectWrite format. Size is quantized to tenths of a DIP (no float hashing
/// or NAN equality traps) and every field is normalized by [`Self::new`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct TextFormatKey {
    pub(crate) dpi: u32,
    pub(crate) size_tenths: u32,
    pub(crate) weight: u32,
    pub(crate) style: u32,
    pub(crate) family_id: u16,
    /// Interned locale profile id; 0 is the stable default (en-US).
    pub(crate) locale_id: u16,
    /// Line height in thousandths of the resolved font size; 0 = default leading.
    pub(crate) line_height_milli: u32,
    /// Character spacing in tenths of a DIP; 0 = default.
    pub(crate) letter_spacing_tenths: i32,
    /// 0 = leading, 1 = justified.
    pub(crate) text_align: u8,
}

impl TextFormatKey {
    /// Normalized key: bogus DPI falls back to 96, zero size/weight to the
    /// 13.0px / 400 defaults, out-of-range sizes/weights are clamped, and
    /// unknown style values fall back to normal.
    pub(crate) fn new(dpi: u32, size_tenths: u32, weight: u32, style: u32, family_id: u16) -> Self {
        Self {
            dpi: normalize_dpi(dpi.min(i32::MAX as u32) as i32),
            size_tenths: normalize_size_tenths(size_tenths),
            weight: normalize_weight(weight),
            style: normalize_style(style),
            family_id,
            locale_id: DEFAULT_LOCALE_ID,
            line_height_milli: 0,
            letter_spacing_tenths: 0,
            text_align: 0,
        }
    }

    /// Locale-normalized copy of this key; unknown/invalid tags fall back to en-US.
    pub(crate) fn with_locale(mut self, locale: Option<&str>) -> Self {
        self.locale_id = TextLocale::from_tag(locale).id();
        self
    }

    /// Default style key for a target locale (default bytes are unchanged).
    pub(crate) fn for_locale(dpi: u32, locale: Option<&str>) -> Self {
        Self::for_dpi(dpi).with_locale(locale)
    }

    pub(crate) fn locale(self) -> TextLocale {
        TextLocale::from_id(self.locale_id)
    }

    /// Default typography for a DPI: Segoe UI, 13.0px, weight 400, upright.
    pub(crate) fn for_dpi(dpi: u32) -> Self {
        Self::new(
            dpi,
            DEFAULT_SIZE_TENTHS,
            DEFAULT_WEIGHT,
            DEFAULT_FONT_STYLE,
            DEFAULT_FAMILY_ID,
        )
    }

    /// Default typography for a float DPI (e.g. GetDpiForWindow).
    #[cfg(test)]
    pub(crate) fn for_dpi_f32(dpi: f32) -> Self {
        Self::for_dpi(dpi_key(dpi))
    }

    /// Unscaled font size in DIPs (96-DPI pixels); the builder applies the
    /// per-DPI scale.
    pub(crate) fn size_dips(&self) -> f32 {
        self.size_tenths as f32 / 10.0
    }
}

impl Default for TextFormatKey {
    fn default() -> Self {
        Self::for_dpi(DEFAULT_DPI)
    }
}

/// Optional per-patch typography overrides. `None` leaves the shared default:
/// 13.0 DIPs, weight 400, upright, Segoe UI. Sizes are in DIPs (96-DPI px).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct TextStyleOverride<'a> {
    pub(crate) size_dips: Option<f32>,
    pub(crate) weight: Option<u32>,
    pub(crate) italic: Option<bool>,
    pub(crate) family: Option<&'a str>,
    /// Optional line-height multiple of the resolved font size.
    pub(crate) line_height: Option<f32>,
    /// Optional extra glyph advance in DIPs.
    pub(crate) letter_spacing: Option<f32>,
    /// `justify` selects justified layout; other values keep leading.
    pub(crate) text_align: Option<&'a str>,
}

fn normalize_size_tenths(size_tenths: u32) -> u32 {
    if size_tenths == 0 {
        DEFAULT_SIZE_TENTHS
    } else {
        size_tenths.clamp(MIN_SIZE_TENTHS, MAX_SIZE_TENTHS)
    }
}

fn normalize_weight(weight: u32) -> u32 {
    if weight == 0 {
        DEFAULT_WEIGHT
    } else {
        weight.clamp(1, MAX_WEIGHT)
    }
}

fn normalize_style(style: u32) -> u32 {
    if style <= DWRITE_FONT_STYLE_ITALIC.0 as u32 {
        style
    } else {
        DEFAULT_FONT_STYLE
    }
}

/// Interned family names referenced by [`TextFormatKey::family_id`]. Id 0 is
/// always the shared default (Segoe UI), so the common path needs no lookup of
/// a string key and never allocates for the family name.
pub(crate) struct FontFamilyRegistry {
    names: Vec<String>,
}

impl FontFamilyRegistry {
    pub(crate) fn new() -> Self {
        Self {
            names: vec![DEFAULT_FAMILY_NAME.to_owned()],
        }
    }

    /// Stable id for a family name (case-insensitive). Blank names and a full
    /// table fall back to the default family instead of growing unbounded.
    pub(crate) fn intern(&mut self, family: &str) -> u16 {
        let name = family.trim();
        if name.is_empty() {
            return DEFAULT_FAMILY_ID;
        }
        if let Some(index) = self
            .names
            .iter()
            .position(|existing| existing.eq_ignore_ascii_case(name))
        {
            return index as u16;
        }
        if self.names.len() >= u16::MAX as usize {
            return DEFAULT_FAMILY_ID;
        }
        let id = self.names.len() as u16;
        self.names.push(name.to_owned());
        id
    }

    pub(crate) fn name(&self, family_id: u16) -> &str {
        self.names
            .get(family_id as usize)
            .map(String::as_str)
            .unwrap_or(DEFAULT_FAMILY_NAME)
    }
}

/// Small bounded LRU shared by the text-format cache, the text-layout cache
/// and the D2D bitmap cache. Entries are keyed by identity; reads refresh
/// recency so a hot entry is never evicted by one-shot traffic.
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

    /// Insert or refresh an entry, returning `true` when the least-recently-
    /// used entry was evicted to stay within capacity.
    pub(crate) fn insert(&mut self, key: K, value: V) -> bool {
        self.clock = self.clock.wrapping_add(1);
        let mut evicted = false;
        if !self.entries.contains_key(&key) && self.entries.len() >= self.capacity {
            if let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, (stamp, _))| *stamp)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest);
                evicted = true;
            }
        }
        self.entries.insert(key, (self.clock, value));
        evicted
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }
}

/// Identity of a shaped `IDWriteTextLayout` (proposal 34).
///
/// The paint origin (rect left/top) is intentionally NOT part of the key:
/// moving or scrolling an unchanged text block must keep using the same
/// shaped glyph run. Width/height are quantized onto a 0.5px half-pixel grid
/// (see [`quantize_layout_extent`]) rather than exact f32 bits, so sub-pixel
/// extent jitter while scrolling or dragging reuses the same shaped layout.
/// Text is owned by the key so unchanged text still hits after the caller's
/// buffer is replaced (as happens on every overlay rebuild).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct TextLayoutKey {
    pub(crate) format: TextFormatKey,
    pub(crate) text: String,
    pub(crate) max_width_half_px: u32,
    pub(crate) max_height_half_px: u32,
}

impl TextLayoutKey {
    /// Build a layout identity, or `None` when the text/box cannot produce a
    /// meaningful layout (empty text, non-finite or non-positive extents).
    pub(crate) fn new(
        format: TextFormatKey,
        text: &str,
        max_width: f32,
        max_height: f32,
    ) -> Option<Self> {
        if text.is_empty()
            || !max_width.is_finite()
            || !max_height.is_finite()
            || max_width <= 0.0
            || max_height <= 0.0
        {
            return None;
        }
        Some(Self {
            format,
            text: text.to_owned(),
            max_width_half_px: quantize_layout_extent(max_width),
            max_height_half_px: quantize_layout_extent(max_height),
        })
    }

    #[cfg(test)]
    pub(crate) fn max_width(&self) -> f32 {
        self.max_width_half_px as f32 * LAYOUT_EXTENT_STEP_PX
    }

    #[cfg(test)]
    pub(crate) fn max_height(&self) -> f32 {
        self.max_height_half_px as f32 * LAYOUT_EXTENT_STEP_PX
    }
}

/// Whether `text` may enter the layout LRU. Streaming draft text is rewritten
/// on every delta (fast-growing), so it always takes the uncached fast path;
/// text longer than the per-entry cap is also shaped uncached so one huge
/// entry cannot evict the hot static working set. Length is measured in UTF-16
/// code units, matching what `IDWriteFactory::CreateTextLayout` consumes.
pub(crate) fn should_cache_layout(text: &str, streaming: bool) -> bool {
    !streaming
        && !text.is_empty()
        && text
            .encode_utf16()
            .take(TEXT_LAYOUT_MAX_TEXT_LEN + 1)
            .count()
            <= TEXT_LAYOUT_MAX_TEXT_LEN
}

/// Whether `text` may enter the candidate-width LRU: non-empty and at most
/// [`TEXT_WIDTH_MAX_TEXT_LEN`] UTF-16 code units. Overlong text takes the
/// uncached measuring fast path so it cannot evict the hot candidate set.
pub(crate) fn should_cache_width(text: &str) -> bool {
    !text.is_empty()
        && text
            .encode_utf16()
            .take(TEXT_WIDTH_MAX_TEXT_LEN + 1)
            .count()
            <= TEXT_WIDTH_MAX_TEXT_LEN
}

/// Identity of a cached candidate-width measurement: the normalized measuring
/// format (`dpi`, size, weight, style, family) plus the exact candidate text.
/// The box extents are constant for every candidate measurement, so they are
/// not part of this key (unlike the static [`TextLayoutKey`]).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct WidthMeasureKey {
    pub(crate) format: TextFormatKey,
    pub(crate) text: String,
}

impl WidthMeasureKey {
    /// Build a width identity, or `None` when the text is empty or above the
    /// UTF-16 code unit cap (caller then measures uncached).
    pub(crate) fn new(format: TextFormatKey, text: &str) -> Option<Self> {
        if should_cache_width(text) {
            Some(Self {
                format,
                text: text.to_owned(),
            })
        } else {
            None
        }
    }
}

/// Deterministic candidate-width cache diagnostics (test-only accessor).
/// A hit means `CreateTextLayout` was skipped for an identical
/// `(format, text)`; a bypass is overlong text measured uncached.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[allow(dead_code)]
pub(crate) struct WidthCacheStats {
    pub(crate) hits: u64,
    pub(crate) misses: u64,
    pub(crate) evictions: u64,
    pub(crate) bypasses: u64,
}

/// Locale default uses the locale's offline primary font; an explicit interned
/// family override always wins for non-default family ids.
fn effective_font_family<'a>(
    locale: TextLocale,
    family_id: u16,
    families: &'a FontFamilyRegistry,
) -> &'a str {
    if family_id == DEFAULT_FAMILY_ID {
        locale.primary_font()
    } else {
        families.name(family_id)
    }
}

fn build_text_format_with_family(
    factory: &IDWriteFactory,
    key: &TextFormatKey,
    family: &str,
    locale: &str,
) -> Option<IDWriteTextFormat> {
    unsafe {
        let scale = (key.dpi as f32 / 96.0).clamp(0.75, 4.0);
        let family_wide = wide(family);
        let locale_wide = wide(locale);
        let format = factory
            .CreateTextFormat(
                PCWSTR::from_raw(family_wide.as_ptr()),
                None,
                DWRITE_FONT_WEIGHT(key.weight as i32),
                DWRITE_FONT_STYLE(key.style as i32),
                DWRITE_FONT_STRETCH_NORMAL,
                key.size_dips() * scale,
                PCWSTR::from_raw(locale_wide.as_ptr()),
            )
            .ok()?;
        let _ = format.SetTextAlignment(DWRITE_TEXT_ALIGNMENT_LEADING);
        let _ = format.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_NEAR);
        if key.text_align == 1 {
            let _ = format.SetTextAlignment(DWRITE_TEXT_ALIGNMENT_JUSTIFIED);
        }
        if key.line_height_milli > 0 {
            let line_height = key.size_dips() * scale * (key.line_height_milli as f32 / 1000.0);
            if line_height.is_finite() && line_height > 0.0 {
                let _ = format.SetLineSpacing(
                    DWRITE_LINE_SPACING_METHOD_UNIFORM,
                    line_height,
                    line_height * 0.8,
                );
            }
        }
        Some(format)
    }
}

fn create_text_layout(
    factory: &IDWriteFactory,
    format: &IDWriteTextFormat,
    text: &str,
    max_width: f32,
    max_height: f32,
    key: &TextFormatKey,
) -> Option<IDWriteTextLayout> {
    let utf16: Vec<u16> = text.encode_utf16().collect();
    if utf16.is_empty() {
        return None;
    }
    let layout = unsafe { factory.CreateTextLayout(&utf16, format, max_width, max_height).ok()? };
    if key.letter_spacing_tenths != 0 {
        if let Ok(layout1) = layout.cast::<IDWriteTextLayout1>() {
            let scale = (key.dpi as f32 / 96.0).clamp(0.75, 4.0);
            let spacing = key.letter_spacing_tenths as f32 / 10.0 * scale;
            let _ = unsafe { layout1.SetCharacterSpacing(
                spacing,
                spacing,
                0.0,
                DWRITE_TEXT_RANGE { startPosition: 0, length: utf16.len() as u32 },
            ) };
        }
    }
    Some(layout)
}

/// Per-format + per-layout DirectWrite LRUs (proposal 34). Interior mutability
/// lets `&self` draw paths (D2D `paint`/`text`, DComp `text`) share the caches.
pub(crate) struct TextFormatCache {
    factory: IDWriteFactory,
    formats: RefCell<LruCache<TextFormatKey, IDWriteTextFormat>>,
    layouts: RefCell<LruCache<TextLayoutKey, IDWriteTextLayout>>,
    /// Candidate-width measurements, isolated from the static `layouts` LRU
    /// so churning candidate labels never evict committed shaped layouts.
    width_cache: RefCell<LruCache<WidthMeasureKey, i32>>,
    width_stats: RefCell<WidthCacheStats>,
    families: RefCell<FontFamilyRegistry>,
}

impl TextFormatCache {
    pub(crate) fn new(factory: IDWriteFactory) -> Self {
        Self::with_capacities(
            factory,
            TEXT_FORMAT_CACHE_CAPACITY,
            TEXT_LAYOUT_CACHE_CAPACITY,
        )
    }

    fn with_capacities(
        factory: IDWriteFactory,
        format_capacity: usize,
        layout_capacity: usize,
    ) -> Self {
        Self::with_width_capacity(
            factory,
            format_capacity,
            layout_capacity,
            TEXT_WIDTH_CACHE_CAPACITY,
        )
    }

    fn with_width_capacity(
        factory: IDWriteFactory,
        format_capacity: usize,
        layout_capacity: usize,
        width_capacity: usize,
    ) -> Self {
        Self {
            factory,
            formats: RefCell::new(LruCache::new(format_capacity)),
            layouts: RefCell::new(LruCache::new(layout_capacity)),
            width_cache: RefCell::new(LruCache::new(width_capacity)),
            width_stats: RefCell::new(WidthCacheStats::default()),
            families: RefCell::new(FontFamilyRegistry::new()),
        }
    }

    /// Intern a font family name for [`TextFormatKey::family_id`]. Id 0 is
    /// always Segoe UI; re-interning the same name returns the same id.
    /// (Public API for styled text callers; current overlay text uses the
    /// default family and therefore does not intern one yet.)
    #[allow(dead_code)]
    pub(crate) fn intern_family(&self, family: &str) -> u16 {
        self.families.borrow_mut().intern(family)
    }

    /// Cached format for a normalized DPI key, created on first use.
    /// Delegates to the default (13.0px Segoe UI normal) style key.
    #[cfg(test)]
    pub(crate) fn format_for_key(&self, dpi_key: u32) -> Option<IDWriteTextFormat> {
        self.format(TextFormatKey::for_dpi(dpi_key))
    }

    /// Cached format for a float DPI (e.g. GetDpiForWindow).
    #[cfg(test)]
    pub(crate) fn format_for_dpi(&self, dpi: f32) -> Option<IDWriteTextFormat> {
        self.format(TextFormatKey::for_dpi_f32(dpi))
    }

    /// Cached default format for an explicit BCP-47 locale (None -> en-US).
    pub(crate) fn format_for_locale(&self, dpi: u32, locale: Option<&str>) -> Option<IDWriteTextFormat> {
        self.format(TextFormatKey::for_locale(dpi, locale))
    }

    /// Cached format for a full style key (proposal 34).
    pub(crate) fn format(&self, key: TextFormatKey) -> Option<IDWriteTextFormat> {
        if let Some(format) = self.formats.borrow_mut().get(&key) {
            return Some(format);
        }
        let format = {
            let families = self.families.borrow();
            let locale = key.locale();
            let family = effective_font_family(locale, key.family_id, &families);
            build_text_format_with_family(&self.factory, &key, family, locale.bcp47())?
        };
        self.formats.borrow_mut().insert(key, format.clone());
        Some(format)
    }

    /// Resolve optional per-patch typography overrides into a normalized
    /// cache key for `dpi`, interning the family name when present. Missing or
    /// bogus overrides fall back to the shared default style (13.0px, weight
    /// 400, upright, Segoe UI family id 0), exactly like [`TextFormatKey::for_dpi`].
    pub(crate) fn style_key(&self, dpi: u32, style: TextStyleOverride<'_>) -> TextFormatKey {
        let mut key = TextFormatKey::for_dpi(dpi);
        if let Some(size) = style.size_dips {
            if size.is_finite() && size > 0.0 {
                key.size_tenths = normalize_size_tenths((size * 10.0).round().max(1.0) as u32);
            }
        }
        if let Some(weight) = style.weight {
            key.weight = normalize_weight(weight);
        }
        if let Some(italic) = style.italic {
            key.style = if italic {
                DWRITE_FONT_STYLE_ITALIC.0 as u32
            } else {
                DEFAULT_FONT_STYLE
            };
        }
        if let Some(family) = style.family {
            key.family_id = self.intern_family(family);
        }
        let mut normalized = TextFormatKey::new(key.dpi, key.size_tenths, key.weight, key.style, key.family_id);
        if let Some(line_height) = style.line_height {
            if line_height.is_finite() && line_height > 0.0 {
                normalized.line_height_milli = (line_height * 1000.0).round().clamp(500.0, 4000.0) as u32;
            }
        }
        if let Some(letter_spacing) = style.letter_spacing {
            if letter_spacing.is_finite() {
                normalized.letter_spacing_tenths = (letter_spacing * 10.0).round().clamp(-1000.0, 1000.0) as i32;
            }
        }
        if style.text_align.is_some_and(|align| align.eq_ignore_ascii_case("justify")) {
            normalized.text_align = 1;
        }
        normalized
    }

    /// Like `style_key`, but attests the target locale as an extra cache dimension.
    pub(crate) fn style_key_for_locale(
        &self,
        dpi: u32,
        style: TextStyleOverride<'_>,
        locale: Option<&str>,
    ) -> TextFormatKey {
        self.style_key(dpi, style).with_locale(locale)
    }

    /// Shaped `IDWriteTextLayout` for `text` in a `max_width` x `max_height`
    /// box (proposal 34).
    ///
    /// Static / committed text is served from the bounded layout LRU;
    /// repeated frames with the same text, format and box extents reuse the
    /// shaped glyph run even when the block has moved. `streaming == true`
    /// forces a fresh, uncached layout for fast-growing draft text, and text
    /// above [`TEXT_LAYOUT_MAX_TEXT_LEN`] UTF-16 code units is also built
    /// uncached. The caller owns the returned layout for that frame.
    pub(crate) fn layout(
        &self,
        format: TextFormatKey,
        text: &str,
        max_width: f32,
        max_height: f32,
        streaming: bool,
    ) -> Option<IDWriteTextLayout> {
        if text.is_empty() {
            return None;
        }
        let text_format = self.format(format)?;
        if should_cache_layout(text, streaming) {
            if let Some(key) = TextLayoutKey::new(format, text, max_width, max_height) {
                if let Some(layout) = self.layouts.borrow_mut().get(&key) {
                    return Some(layout);
                }
                let layout =
                    create_text_layout(&self.factory, &text_format, text, max_width, max_height, &format)?;
                self.layouts.borrow_mut().insert(key, layout.clone());
                return Some(layout);
            }
        }
        create_text_layout(&self.factory, &text_format, text, max_width, max_height, &format)
    }

    #[cfg(test)]
    pub(crate) fn layout_len(&self) -> usize {
        self.layouts.borrow().len()
    }

    /// Measure the single-line advance width of `text` in physical pixels from
    /// a real DirectWrite layout in the cached `(dpi, size_dips, weight) /
    /// Segoe UI` format. Used by the ink candidate strip so a mixed CJK/Latin
    /// entry is sized from its actual glyph advances instead of the `.58em`
    /// heuristic.
    ///
    /// Successful measurements are cached in the independent 128-entry
    /// `width_cache` keyed by the normalized format plus exact text, so a
    /// repeated candidate on every 60/120Hz frame does not rebuild a measuring
    /// `IDWriteTextLayout`. Text above [`TEXT_WIDTH_MAX_TEXT_LEN`] UTF-16 code
    /// units (and empty/invalid input) bypasses the cache, and the measuring
    /// layout is always created uncached in a wide box so it never thrashes the
    /// static layout LRU. Every failure path — invalid size, missing format,
    /// layout creation error, non-finite/zero metric — returns `None` without
    /// inserting anything, so callers keep their deterministic fallback; this
    /// never panics.
    pub(crate) fn measure_text_width_px(
        &self,
        dpi: u32,
        size_dips: f32,
        weight: u32,
        text: &str,
    ) -> Option<i32> {
        if text.is_empty() || !size_dips.is_finite() || size_dips <= 0.0 {
            return None;
        }
        let size_tenths = (size_dips * 10.0).round().clamp(1.0, u32::MAX as f32) as u32;
        let key = TextFormatKey::new(
            dpi,
            size_tenths,
            weight,
            DEFAULT_FONT_STYLE,
            DEFAULT_FAMILY_ID,
        );
        let width_key = WidthMeasureKey::new(key, text);
        if let Some(width_key) = width_key.as_ref() {
            let cached = self.width_cache.borrow_mut().get(width_key);
            if let Some(width) = cached {
                self.width_stats.borrow_mut().hits += 1;
                return Some(width);
            }
            self.width_stats.borrow_mut().misses += 1;
        } else {
            self.width_stats.borrow_mut().bypasses += 1;
        }
        let width = self.measure_text_width_px_uncached(key, text)?;
        if let Some(width_key) = width_key {
            let evicted = self.width_cache.borrow_mut().insert(width_key, width);
            if evicted {
                self.width_stats.borrow_mut().evictions += 1;
            }
        }
        Some(width)
    }

    /// Uncached measuring layout path shared by width-cache misses and the
    /// overlong-text bypass. Never touches the static layout LRU.
    fn measure_text_width_px_uncached(&self, key: TextFormatKey, text: &str) -> Option<i32> {
        let format = self.format(key)?;
        // Wide enough that a short candidate never wraps; the caller clamps the
        // resulting strip to its 420 DIP cap, which is far below this box.
        let layout = create_text_layout(&self.factory, &format, text, 16_384.0, 16_384.0, &key)?;
        let mut metrics = DWRITE_TEXT_METRICS::default();
        unsafe { layout.GetMetrics(&mut metrics).ok()? };
        // Include trailing whitespace: a candidate label padded with spaces must
        // still fit on one line in the draw layout's text rect.
        let width = metrics.widthIncludingTrailingWhitespace.max(metrics.width);
        if !width.is_finite() || width <= 0.0 {
            return None;
        }
        // Round up with one physical pixel of slack so the shaped draw layout
        // (box extents == strip text rect) never re-wraps on metric rounding.
        Some((width.ceil() as i64).saturating_add(1).min(i32::MAX as i64) as i32)
    }

    #[cfg(test)]
    pub(crate) fn format_len(&self) -> usize {
        self.formats.borrow().len()
    }

    /// Test-only diagnostics: number of entries currently held by the
    /// width cache (always `<= TEXT_WIDTH_CACHE_CAPACITY`).
    #[cfg(test)]
    pub(crate) fn width_cache_len(&self) -> usize {
        self.width_cache.borrow().len()
    }

    /// Deterministic hit / miss / eviction / bypass counters for the
    /// candidate-width cache; see [`WidthCacheStats`].
    #[cfg(test)]
    pub(crate) fn width_cache_stats(&self) -> WidthCacheStats {
        *self.width_stats.borrow()
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

thread_local! {
    /// #129: one DirectWrite format/layout/measure cache shared by every
    /// overlay backend on this thread. DirectWrite COM objects are thread-bound
    /// so this deliberately uses Rc (not Arc/Mutex).
    static SHARED_OVERLAY_TEXT_FORMATS: RefCell<Option<Rc<TextFormatCache>>> =
        const { RefCell::new(None) };
}

/// Return the overlay thread's one shared TextFormatCache. The first caller
/// creates it from `factory`; every later D2D painter, DComp pipeline and
/// candidate-width measure receives a cheap Rc clone. Rc's last drop releases
/// the DirectWrite references automatically — individual painters must not
/// call `TextFormatCache::clear` on this shared cache.
pub(crate) fn shared_overlay_text_formats(factory: &IDWriteFactory) -> Rc<TextFormatCache> {
    SHARED_OVERLAY_TEXT_FORMATS.with(|slot| {
        let mut slot = slot.borrow_mut();
        if slot.is_none() {
            *slot = Some(Rc::new(TextFormatCache::new(factory.clone())));
        }
        slot.as_ref()
            .expect("shared overlay text cache initialized")
            .clone()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Graphics::DirectWrite::{DWriteCreateFactory, DWRITE_FACTORY_TYPE_SHARED};

    fn dwrite_factory() -> IDWriteFactory {
        unsafe { DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED) }
            .expect("DirectWrite shared factory must be available to the unit tests")
    }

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
        assert!(TEXT_LAYOUT_CACHE_CAPACITY >= 16);
        assert!(TEXT_LAYOUT_CACHE_CAPACITY <= 256);
        assert!(TEXT_LAYOUT_MAX_TEXT_LEN >= 64);
        assert!(TEXT_LAYOUT_MAX_TEXT_LEN <= 4096);
        assert_eq!(TEXT_WIDTH_CACHE_CAPACITY, 128);
        assert_eq!(TEXT_WIDTH_MAX_TEXT_LEN, 256);
    }

    #[test]
    fn text_format_key_is_stack_small_copy_and_separates_every_style_dimension() {
        assert!(std::mem::size_of::<TextFormatKey>() <= 32);
        let base = TextFormatKey::for_dpi(96);
        assert_eq!(base, TextFormatKey::new(96, 130, 400, 0, 0));
        assert_eq!(base.size_dips(), 13.0);
        assert_eq!(base.family_id, DEFAULT_FAMILY_ID);
        // Copy semantics: a copy compares equal without heap ownership.
        let copy = base;
        assert_eq!(copy, base);

        let variants = [
            TextFormatKey::new(120, 130, 400, 0, 0),  // dpi
            TextFormatKey::new(96, 140, 400, 0, 0),   // size_tenths
            TextFormatKey::new(96, 130, 700, 0, 0),   // weight
            TextFormatKey::new(96, 130, 400, 2, 0),   // style (italic)
            TextFormatKey::new(96, 130, 400, 0, 1),   // family_id
        ];
        for variant in variants {
            assert_ne!(variant, base, "every style dimension must be part of the key");
        }
        let mut set = std::collections::HashSet::new();
        set.insert(base);
        for variant in variants {
            set.insert(variant);
        }
        assert_eq!(set.len(), 6, "hash/eq agree across all style dimensions");
    }

    #[test]
    fn text_format_key_normalizes_bogus_values() {
        assert_eq!(TextFormatKey::new(0, 0, 0, 99, 0), TextFormatKey::for_dpi(96));
        assert_eq!(TextFormatKey::new(10_000, 130, 400, 0, 0).dpi, 480);
        assert_eq!(TextFormatKey::new(96, 100_000, 400, 0, 0).size_tenths, 640);
        assert_eq!(TextFormatKey::new(96, 1, 400, 0, 0).size_tenths, 10);
        assert_eq!(TextFormatKey::new(96, 130, 5_000, 0, 0).weight, 999);
        assert_eq!(TextFormatKey::new(96, 130, 400, 1, 0).style, 1);
        assert_eq!(TextFormatKey::new(96, 130, 400, 3, 0).style, 0);
        // Fractional sizes survive as tenths and stay distinct keys.
        assert_eq!(TextFormatKey::new(96, 125, 400, 0, 0).size_dips(), 12.5);
        assert_ne!(
            TextFormatKey::new(96, 125, 400, 0, 0),
            TextFormatKey::new(96, 130, 400, 0, 0)
        );
    }

    #[test]
    fn lru_cache_evicts_multi_style_format_keys_independently() {
        let mut cache: LruCache<TextFormatKey, &'static str> = LruCache::new(2);
        let regular = TextFormatKey::for_dpi(120);
        let bold = TextFormatKey::new(120, 130, 700, 0, 0);
        let italic = TextFormatKey::new(120, 130, 400, 2, 0);
        cache.insert(regular, "regular");
        cache.insert(bold, "bold");
        // A hit on the regular style refreshes it, leaving bold as the LRU.
        assert_eq!(cache.get(&regular), Some("regular"));
        cache.insert(italic, "italic");
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.get(&regular), Some("regular"));
        assert_eq!(cache.get(&italic), Some("italic"));
        assert_eq!(cache.get(&bold), None, "style entry evicted, not aliased");
    }

    #[test]
    fn font_family_registry_interns_stable_ids_and_falls_back() {
        let mut registry = FontFamilyRegistry::new();
        assert_eq!(registry.name(DEFAULT_FAMILY_ID), DEFAULT_FAMILY_NAME);
        let id = registry.intern("Consolas");
        assert_ne!(id, DEFAULT_FAMILY_ID);
        assert_eq!(registry.intern("  consolas "), id, "intern is case-insensitive");
        assert_eq!(registry.name(id), "Consolas");
        assert_eq!(registry.intern("--"), id + 1);
        assert_eq!(registry.intern(""), DEFAULT_FAMILY_ID);
        assert_eq!(registry.intern("Segoe UI"), DEFAULT_FAMILY_ID);
        assert_eq!(registry.name(9_999), DEFAULT_FAMILY_NAME);
    }

    #[test]
    fn layout_key_semantics_include_format_text_and_extents_but_not_position() {
        let regular = TextFormatKey::for_dpi(96);
        let bold = TextFormatKey::new(96, 130, 700, 0, 0);
        let a = TextLayoutKey::new(regular, "hello", 200.0, 40.0).unwrap();
        // Identical geometry rebuilds the same identity (new String each frame).
        assert_eq!(a, TextLayoutKey::new(regular, "hello", 200.0, 40.0).unwrap());
        assert_eq!(a.max_width(), 200.0);
        assert_eq!(a.max_height(), 40.0);
        // Text and style dimensions are part of the identity.
        assert_ne!(a, TextLayoutKey::new(regular, "hellO", 200.0, 40.0).unwrap());
        assert_ne!(a, TextLayoutKey::new(bold, "hello", 200.0, 40.0).unwrap());
        // Both box extents matter (wrap/reflow changes the shaped layout).
        assert_ne!(a, TextLayoutKey::new(regular, "hello", 201.0, 40.0).unwrap());
        assert_ne!(a, TextLayoutKey::new(regular, "hello", 200.0, 41.0).unwrap());
        // The key has no position field at all: only the two extents encode the box.
        assert_eq!(
            std::mem::size_of::<TextLayoutKey>(),
            std::mem::size_of::<(TextFormatKey, String, u32, u32)>()
        );
    }

    #[test]
    fn layout_key_rejects_empty_text_and_degenerate_extents() {
        let format = TextFormatKey::for_dpi(96);
        assert!(TextLayoutKey::new(format, "", 200.0, 40.0).is_none());
        assert!(TextLayoutKey::new(format, "hi", 0.0, 40.0).is_none());
        assert!(TextLayoutKey::new(format, "hi", 200.0, 0.0).is_none());
        assert!(TextLayoutKey::new(format, "hi", -1.0, 40.0).is_none());
        assert!(TextLayoutKey::new(format, "hi", f32::NAN, 40.0).is_none());
        assert!(TextLayoutKey::new(format, "hi", 200.0, f32::INFINITY).is_none());
    }

    #[test]
    fn layout_policy_bypasses_streaming_drafts_and_overlong_text() {
        assert!(should_cache_layout("hello", false));
        assert!(should_cache_layout("hello", false));
        assert!(!should_cache_layout("hello", true), "streaming draft never cached");
        assert!(!should_cache_layout("", false), "empty text never cached");

        let at_limit = "a".repeat(TEXT_LAYOUT_MAX_TEXT_LEN);
        assert!(should_cache_layout(&at_limit, false));
        let over_limit = "a".repeat(TEXT_LAYOUT_MAX_TEXT_LEN + 1);
        assert!(!should_cache_layout(&over_limit, false), "overlong text bypasses");
        assert!(!should_cache_layout(&at_limit, true), "streaming bypass wins even at limit");

        // Budget is UTF-16 code units: CJK chars count 1, emoji count 2.
        let cjk_at_limit = "字".repeat(TEXT_LAYOUT_MAX_TEXT_LEN);
        assert!(should_cache_layout(&cjk_at_limit, false));
        let emoji = "😀".repeat(TEXT_LAYOUT_MAX_TEXT_LEN / 2);
        assert_eq!(emoji.encode_utf16().count(), TEXT_LAYOUT_MAX_TEXT_LEN);
        assert!(should_cache_layout(&emoji, false));
        let emoji_over = "😀".repeat(TEXT_LAYOUT_MAX_TEXT_LEN / 2 + 1);
        assert!(!should_cache_layout(&emoji_over, false));
    }

    #[test]
    fn dwrite_legacy_dpi_lookups_delegate_to_the_default_style_key() {
        let cache = TextFormatCache::new(dwrite_factory());
        let by_dpi = cache.format_for_dpi(120.0).unwrap();
        let by_key = cache.format(TextFormatKey::for_dpi(120)).unwrap();
        assert_eq!(by_dpi, by_key, "format_for_dpi must hit the default style key");
        assert_eq!(cache.format_len(), 1);
        assert_eq!(cache.format_for_key(120).unwrap(), by_key);
        // Another DPI still allocates its own format, not the 96-DPI one.
        let other = cache.format_for_key(144).unwrap();
        assert_ne!(other, by_key);
        assert_eq!(cache.format_len(), 2);
    }

    #[test]
    fn dwrite_layout_cache_reuses_identical_static_layouts_and_separates_styles() {
        let cache = TextFormatCache::new(dwrite_factory());
        let regular = TextFormatKey::for_dpi(96);
        let bold = TextFormatKey::new(96, 130, 700, 0, 0);
        assert_eq!(cache.layout_len(), 0);
        let a = cache.layout(regular, "hello", 200.0, 40.0, false).unwrap();
        let a_again = cache.layout(regular, "hello", 200.0, 40.0, false).unwrap();
        assert_eq!(a, a_again, "same key must reuse the shaped layout");
        assert_eq!(cache.layout_len(), 1);
        // Same text/box but a different weight must be a distinct layout.
        let b = cache.layout(bold, "hello", 200.0, 40.0, false).unwrap();
        assert_ne!(a, b);
        assert_eq!(cache.layout_len(), 2);
        // Same text moved to a new origin: same box extents -> still a hit.
        let moved = cache.layout(regular, "hello", 200.0, 40.0, false).unwrap();
        assert_eq!(a, moved);
        assert_eq!(cache.layout_len(), 2);
        // Format cache holds one entry per style key as well.
        assert_eq!(cache.format_len(), 2);
        let regular_format = cache.format(regular).unwrap();
        let bold_format = cache.format(bold).unwrap();
        assert_ne!(regular_format, bold_format);
    }

    #[test]
    fn dwrite_layout_cache_bypasses_streaming_drafts_and_overlong_text() {
        let cache = TextFormatCache::new(dwrite_factory());
        let key = TextFormatKey::for_dpi(96);
        let draft1 = cache.layout(key, "draft", 200.0, 40.0, true).unwrap();
        let draft2 = cache.layout(key, "draft", 200.0, 40.0, true).unwrap();
        assert_ne!(draft1, draft2, "streaming drafts are shaped fresh");
        assert_eq!(cache.layout_len(), 0, "streaming never enters the LRU");

        let long = "a".repeat(TEXT_LAYOUT_MAX_TEXT_LEN + 1);
        let long1 = cache.layout(key, &long, 200.0, 40.0, false).unwrap();
        let long2 = cache.layout(key, &long, 200.0, 40.0, false).unwrap();
        assert_ne!(long1, long2, "overlong text is shaped every call");
        assert_eq!(cache.layout_len(), 0, "overlong text is not inserted");

        let cached = cache.layout(key, "cache me", 200.0, 40.0, false).unwrap();
        let cached_again = cache.layout(key, "cache me", 200.0, 40.0, false).unwrap();
        assert_eq!(cached, cached_again);
        assert_eq!(cache.layout_len(), 1);
    }

    #[test]
    fn layout_key_quantizes_extents_to_the_half_pixel_grid() {
        let format = TextFormatKey::for_dpi(96);
        // 0.1px jitter lands in the same half-pixel bucket -> same cache key.
        let a = TextLayoutKey::new(format, "hello", 100.1, 40.1).unwrap();
        let b = TextLayoutKey::new(format, "hello", 100.2, 40.2).unwrap();
        assert_eq!(a, b, "sub-pixel jitter must not miss the layout LRU");
        assert_eq!(a.max_width(), 100.0);
        assert_eq!(a.max_height(), 40.0);
        // A real half-pixel boundary change is still a distinct key.
        let c = TextLayoutKey::new(format, "hello", 100.4, 40.4).unwrap();
        assert_ne!(a, c);
        assert_eq!(c.max_width(), 100.5);
        assert_eq!(c.max_height(), 40.5);
        // Quantized extents are stable across repeats and the axes are independent.
        assert_eq!(c, TextLayoutKey::new(format, "hello", 100.4, 40.4).unwrap());
        assert_ne!(c, TextLayoutKey::new(format, "hello", 100.4, 40.1).unwrap());
        assert_eq!(quantize_layout_extent(0.01), 1, "tiny extents clamp to half a pixel");
        assert_eq!(quantize_layout_extent(f32::MAX), u32::MAX);
        assert_eq!(quantize_layout_extent(100.1) as f32 * LAYOUT_EXTENT_STEP_PX, 100.0);
    }

    #[test]
    fn measure_text_width_px_uses_real_dwrite_advances_without_touching_the_layout_lru() {
        let cache = TextFormatCache::new(dwrite_factory());
        assert_eq!(cache.measure_text_width_px(96, 15.0, 400, ""), None);
        assert_eq!(cache.measure_text_width_px(96, f32::NAN, 400, "x"), None);
        assert_eq!(cache.measure_text_width_px(96, 0.0, 400, "x"), None);
        let narrow = cache.measure_text_width_px(96, 15.0, 400, "iiii").unwrap();
        let wide = cache.measure_text_width_px(96, 15.0, 400, "WWWW").unwrap();
        assert!(wide > narrow, "real advances must separate wide and narrow Latin");
        // The old .58em heuristic under-sized W-heavy runs (clipping them):
        // 4 * 0.58 * 15 = 35 px while real Segoe UI W runs are much wider.
        assert!(wide > 35, "measured W run must exceed the .58em heuristic ({wide}px)");
        let cjk = cache.measure_text_width_px(96, 15.0, 400, "你好").unwrap();
        assert!(cjk >= 20, "CJK glyphs must measure near a full em ({cjk}px)");
        let mixed = cache.measure_text_width_px(96, 15.0, 400, "你好abcd").unwrap();
        assert!(mixed > cjk && mixed > wide);
        let bold = cache.measure_text_width_px(96, 15.0, 700, "WWWW").unwrap();
        assert!(bold > 0);
        let at_144 = cache.measure_text_width_px(144, 15.0, 400, "WWWW").unwrap();
        assert!(at_144 > wide, "measurement scales with DPI");
        assert_eq!(cache.layout_len(), 0, "measuring must not thrash the static layout LRU");
    }

    #[test]
    fn style_key_routes_optional_overrides_to_distinct_normalized_keys() {
        let cache = TextFormatCache::new(dwrite_factory());
        let base = cache.style_key(96, TextStyleOverride::default());
        assert_eq!(base, TextFormatKey::for_dpi(96));
        // Explicit default-valued overrides collapse to the default key.
        assert_eq!(
            cache.style_key(
                96,
                TextStyleOverride {
                    size_dips: Some(13.0),
                    weight: Some(400),
                    italic: Some(false),
                    family: Some("Segoe UI"),
                    line_height: None,
                    letter_spacing: None,
                    text_align: None,
                },
            ),
            base
        );
        let size = cache.style_key(96, TextStyleOverride { size_dips: Some(18.5), ..Default::default() });
        assert_eq!(size.size_tenths, 185);
        assert_eq!(size.size_dips(), 18.5);
        let bold = cache.style_key(96, TextStyleOverride { weight: Some(700), ..Default::default() });
        assert_eq!(bold.weight, 700);
        let italic = cache.style_key(96, TextStyleOverride { italic: Some(true), ..Default::default() });
        assert_eq!(italic.style, DWRITE_FONT_STYLE_ITALIC.0 as u32);
        let family = cache.style_key(96, TextStyleOverride { family: Some("Consolas"), ..Default::default() });
        assert_ne!(family.family_id, DEFAULT_FAMILY_ID);
        assert_eq!(cache.families.borrow().name(family.family_id), "Consolas");
        // Re-interning the same family case-insensitively reuses its key.
        assert_eq!(family, cache.style_key(96, TextStyleOverride { family: Some("  consolas "), ..Default::default() }));
        // Bogus overrides fall back to defaults instead of poisoning the cache.
        let bogus = cache.style_key(
            96,
            TextStyleOverride {
                size_dips: Some(f32::NAN),
                weight: Some(0),
                italic: Some(false),
                family: Some("   "),
                line_height: None,
                letter_spacing: None,
                text_align: None,
            },
        );
        assert_eq!(bogus, base);
        assert_eq!(cache.style_key(96, TextStyleOverride { size_dips: Some(-4.0), ..Default::default() }), base);
        assert_eq!(cache.style_key(96, TextStyleOverride { size_dips: Some(1.0), ..Default::default() }).size_tenths, 10);
        assert_eq!(cache.style_key(96, TextStyleOverride { size_dips: Some(9_999.0), ..Default::default() }).size_tenths, 640);
    }

    #[test]
    fn dwrite_layout_cache_hits_quantized_extents_and_separates_optional_styles() {
        let cache = TextFormatCache::new(dwrite_factory());
        let regular = cache.style_key(96, TextStyleOverride::default());
        let a = cache.layout(regular, "hello", 100.1, 40.1, false).unwrap();
        let jitter = cache.layout(regular, "hello", 100.2, 40.2, false).unwrap();
        assert_eq!(a, jitter, "quantized layout key must hit under sub-pixel jitter");
        assert_eq!(cache.layout_len(), 1);

        // Optional style overrides route to distinct format + layout entries.
        let styles = [
            TextStyleOverride { size_dips: Some(18.5), ..Default::default() },
            TextStyleOverride { weight: Some(700), ..Default::default() },
            TextStyleOverride { italic: Some(true), ..Default::default() },
            TextStyleOverride { family: Some("Consolas"), ..Default::default() },
        ];
        let mut seen = std::collections::HashSet::new();
        seen.insert(regular);
        for style in styles {
            let key = cache.style_key(96, style);
            assert!(seen.insert(key), "each optional style override is a distinct format key");
            let styled = cache.layout(key, "hello", 100.1, 40.1, false).unwrap();
            assert_ne!(styled, a, "styled text must not reuse the default layout");
        }
        assert_eq!(cache.layout_len(), 5);
        assert_eq!(cache.format_len(), 5);
        // The default layout still hits after all the styled variants entered the LRU.
        assert_eq!(a, cache.layout(regular, "hello", 100.2, 40.2, false).unwrap());
    }

    #[test]
    fn dwrite_layout_cache_is_bounded_and_evicts_least_recently_used_style() {
        let cache = TextFormatCache::with_capacities(dwrite_factory(), 4, 2);
        let regular = TextFormatKey::for_dpi(96);
        let bold = TextFormatKey::new(96, 130, 700, 0, 0);
        let a = cache.layout(regular, "alpha", 200.0, 40.0, false).unwrap();
        let b = cache.layout(bold, "bravo", 200.0, 40.0, false).unwrap();
        // Refresh `a`; `b` becomes the least recently used entry.
        assert_eq!(a, cache.layout(regular, "alpha", 200.0, 40.0, false).unwrap());
        let c = cache.layout(regular, "charlie", 200.0, 40.0, false).unwrap();
        assert_eq!(cache.layout_len(), 2, "layout cache stays bounded at capacity");
        assert_eq!(a, cache.layout(regular, "alpha", 200.0, 40.0, false).unwrap());
        let b_again = cache.layout(bold, "bravo", 200.0, 40.0, false).unwrap();
        assert_ne!(b, b_again, "evicted bold layout must be re-shaped, not stale");
        assert_eq!(cache.layout_len(), 2);
        assert_ne!(c, b_again);
    }

    #[test]
    fn width_measure_key_is_format_plus_text_and_requires_cacheable_text() {
        let format = TextFormatKey::for_dpi(96);
        assert!(WidthMeasureKey::new(format, "").is_none());
        let at_limit = "a".repeat(TEXT_WIDTH_MAX_TEXT_LEN);
        let key = WidthMeasureKey::new(format, &at_limit).unwrap();
        assert_eq!(key.format, format);
        assert_eq!(key.text, at_limit);
        assert_eq!(WidthMeasureKey::new(format, &at_limit).unwrap(), key);
        let bold = WidthMeasureKey::new(
            TextFormatKey::new(96, 130, 700, 0, 0),
            &at_limit,
        )
        .unwrap();
        assert_ne!(bold, key, "weight is part of the width key");
        assert_ne!(
            WidthMeasureKey::new(TextFormatKey::for_dpi(144), &at_limit).unwrap(),
            key,
            "DPI is part of the width key"
        );
        let over_limit = "a".repeat(TEXT_WIDTH_MAX_TEXT_LEN + 1);
        assert!(WidthMeasureKey::new(format, &over_limit).is_none());
    }

    #[test]
    fn width_cache_reuses_repeated_measurements_without_touching_the_layout_lru() {
        let cache = TextFormatCache::new(dwrite_factory());
        let static_layout = cache
            .layout(TextFormatKey::for_dpi(96), "static", 200.0, 40.0, false)
            .unwrap();
        assert_eq!(cache.layout_len(), 1);

        let first = cache.measure_text_width_px(96, 15.0, 400, "candidate").unwrap();
        assert!(first > 0);
        assert_eq!(cache.width_cache_len(), 1);
        let stats = cache.width_cache_stats();
        assert_eq!(
            (stats.hits, stats.misses, stats.evictions, stats.bypasses),
            (0, 1, 0, 0)
        );

        for _ in 0..120 {
            assert_eq!(
                cache.measure_text_width_px(96, 15.0, 400, "candidate"),
                Some(first)
            );
        }
        let stats = cache.width_cache_stats();
        assert_eq!(stats.hits, 120, "repeated frames hit the width cache");
        assert_eq!(stats.misses, 1);
        assert_eq!(stats.evictions, 0);
        assert_eq!(cache.width_cache_len(), 1);
        assert_eq!(
            cache.layout_len(),
            1,
            "width measurements must not add to the static layout LRU"
        );
        assert_eq!(
            static_layout,
            cache
                .layout(TextFormatKey::for_dpi(96), "static", 200.0, 40.0, false)
                .unwrap(),
            "the static layout entry still hits after candidate measurements"
        );
        assert_eq!(cache.layout_len(), 1);
    }

    #[test]
    fn width_cache_separates_weight_and_dpi_keys_without_cross_talk() {
        let cache = TextFormatCache::new(dwrite_factory());
        let regular_96 = cache.measure_text_width_px(96, 15.0, 400, "WWWW").unwrap();
        let bold_96 = cache.measure_text_width_px(96, 15.0, 700, "WWWW").unwrap();
        let regular_144 = cache.measure_text_width_px(144, 15.0, 400, "WWWW").unwrap();
        assert_ne!(bold_96, regular_96, "weight must not alias the regular width");
        assert!(regular_144 > regular_96, "measurement scales with DPI");
        assert_eq!(cache.width_cache_len(), 3);
        let stats = cache.width_cache_stats();
        assert_eq!((stats.hits, stats.misses), (0, 3));

        // Each distinct format key must return its own cached value.
        assert_eq!(
            cache.measure_text_width_px(96, 15.0, 400, "WWWW"),
            Some(regular_96)
        );
        assert_eq!(
            cache.measure_text_width_px(96, 15.0, 700, "WWWW"),
            Some(bold_96)
        );
        assert_eq!(
            cache.measure_text_width_px(144, 15.0, 400, "WWWW"),
            Some(regular_144)
        );
        let stats = cache.width_cache_stats();
        assert_eq!((stats.hits, stats.misses), (3, 3));
        assert_eq!(cache.width_cache_len(), 3);
        assert_eq!(cache.layout_len(), 0);
    }

    #[test]
    fn shared_overlay_text_formats_is_one_rc_per_thread_and_independent_elsewhere() {
        SHARED_OVERLAY_TEXT_FORMATS.with(|slot| *slot.borrow_mut() = None);
        let factory = dwrite_factory();
        let first = shared_overlay_text_formats(&factory);
        let second = shared_overlay_text_formats(&factory);
        assert!(Rc::ptr_eq(&first, &second), "same overlay thread reuses the same Rc");
        assert_eq!(Rc::strong_count(&first), 3, "thread slot + two callers");
        let other_thread_independent = std::thread::spawn(|| {
            let factory = dwrite_factory();
            let a = shared_overlay_text_formats(&factory);
            let b = shared_overlay_text_formats(&factory);
            Rc::ptr_eq(&a, &b)
        })
        .join()
        .unwrap();
        assert!(other_thread_independent, "another thread has its own cache instance");
        SHARED_OVERLAY_TEXT_FORMATS.with(|slot| {
            slot.borrow_mut().take();
        });
        assert_eq!(Rc::strong_count(&first), 2, "thread slot released; callers retain their Rc");
        drop(first);
        drop(second);
    }

    #[test]
    fn shared_overlay_text_formats_survives_dropping_one_backend_handle() {
        SHARED_OVERLAY_TEXT_FORMATS.with(|slot| *slot.borrow_mut() = None);
        let factory = dwrite_factory();
        let d2d_backend = shared_overlay_text_formats(&factory);
        let dcomp_backend = shared_overlay_text_formats(&factory);
        let _ = d2d_backend.format_for_key(96);
        let cached_formats = d2d_backend.format_len();
        assert!(cached_formats > 0, "the shared cache has warmed formats");
        let before = dcomp_backend.format_len();
        drop(d2d_backend); // a painter drop must not clear the shared cache
        assert_eq!(dcomp_backend.format_len(), before, "entries stay after the first Rc drop");
        assert!(dcomp_backend.format_len() > 0);
        let _ = dcomp_backend.format_for_key(96);
        assert_eq!(dcomp_backend.format_len(), before, "the surviving backend hits the same LRU");
        SHARED_OVERLAY_TEXT_FORMATS.with(|slot| {
            slot.borrow_mut().take();
        });
        drop(dcomp_backend);
    }

    #[test]
    fn width_cache_is_bounded_and_evicts_the_least_recently_used_entry() {
        let cache = TextFormatCache::with_width_capacity(dwrite_factory(), 4, 2, 2);
        let a = cache.measure_text_width_px(96, 15.0, 400, "alpha").unwrap();
        let b = cache.measure_text_width_px(96, 15.0, 400, "bravo").unwrap();
        assert_eq!(cache.width_cache_len(), 2);
        // Refresh alpha; bravo becomes the least recently used entry.
        assert_eq!(cache.measure_text_width_px(96, 15.0, 400, "alpha"), Some(a));
        let c = cache.measure_text_width_px(96, 15.0, 400, "charlie").unwrap();
        assert_eq!(cache.width_cache_len(), 2, "width cache stays bounded");
        let stats = cache.width_cache_stats();
        assert_eq!((stats.hits, stats.misses, stats.evictions), (1, 3, 1));

        // The refreshed alpha survived; evicted bravo is re-measured.
        assert_eq!(cache.measure_text_width_px(96, 15.0, 400, "alpha"), Some(a));
        assert_eq!(cache.measure_text_width_px(96, 15.0, 400, "bravo"), Some(b));
        let stats = cache.width_cache_stats();
        assert_eq!((stats.hits, stats.misses, stats.evictions), (2, 4, 2));
        assert_eq!(cache.width_cache_len(), 2);
        // charlie was evicted by bravo's re-insertion and is measured again.
        assert_eq!(cache.measure_text_width_px(96, 15.0, 400, "charlie"), Some(c));
        assert_eq!(cache.width_cache_stats().misses, 5);
        assert_eq!(cache.width_cache_len(), 2);
        assert_eq!(cache.layout_len(), 0, "width cache is isolated from layout LRU");
        assert_eq!(cache.format_len(), 1, "widths share one measuring format");
    }

    #[test]
    fn width_cache_default_capacity_holds_128_entries_then_evicts() {
        assert_eq!(TEXT_WIDTH_CACHE_CAPACITY, 128);
        let cache = TextFormatCache::new(dwrite_factory());
        for i in 0..TEXT_WIDTH_CACHE_CAPACITY {
            let text = format!("candidate {i}");
            assert!(cache.measure_text_width_px(96, 15.0, 400, &text).is_some());
        }
        assert_eq!(cache.width_cache_len(), 128);
        assert_eq!(cache.width_cache_stats().evictions, 0);

        // Refresh candidate 0 so candidate 1 becomes the LRU entry.
        assert!(cache.measure_text_width_px(96, 15.0, 400, "candidate 0").is_some());
        assert!(cache.measure_text_width_px(96, 15.0, 400, "candidate 128").is_some());
        assert_eq!(cache.width_cache_len(), 128);
        assert_eq!(cache.width_cache_stats().evictions, 1);
        let before = cache.width_cache_stats();
        assert!(cache.measure_text_width_px(96, 15.0, 400, "candidate 0").is_some());
        assert_eq!(cache.width_cache_stats().hits, before.hits + 1);
        assert!(cache.measure_text_width_px(96, 15.0, 400, "candidate 1").is_some());
        assert_eq!(cache.width_cache_stats().misses, before.misses + 1);
        assert_eq!(cache.width_cache_len(), 128);
        assert_eq!(cache.layout_len(), 0, "128 width entries never enter the layout LRU");
    }

    #[test]
    fn width_cache_bypasses_overlong_text_by_utf16_code_unit_budget() {
        let cache = TextFormatCache::new(dwrite_factory());
        let at_limit = "a".repeat(TEXT_WIDTH_MAX_TEXT_LEN);
        assert!(should_cache_width(&at_limit));
        let w1 = cache.measure_text_width_px(96, 15.0, 400, &at_limit).unwrap();
        let w2 = cache.measure_text_width_px(96, 15.0, 400, &at_limit).unwrap();
        assert_eq!(w1, w2);
        assert_eq!(cache.width_cache_len(), 1);
        let stats = cache.width_cache_stats();
        assert_eq!((stats.hits, stats.misses), (1, 1));

        let over = "a".repeat(TEXT_WIDTH_MAX_TEXT_LEN + 1);
        assert!(!should_cache_width(&over));
        let o1 = cache.measure_text_width_px(96, 15.0, 400, &over).unwrap();
        let o2 = cache.measure_text_width_px(96, 15.0, 400, &over).unwrap();
        assert_eq!(o1, o2, "overlong text still measures correctly uncached");
        assert_eq!(cache.width_cache_len(), 1, "overlong text is never inserted");
        let stats = cache.width_cache_stats();
        assert_eq!(
            (stats.hits, stats.misses, stats.evictions, stats.bypasses),
            (1, 1, 0, 2)
        );
        assert_eq!(cache.layout_len(), 0);

        // The budget counts UTF-16 code units: emoji count 2, CJK counts 1.
        let emoji_at_limit = "😀".repeat(TEXT_WIDTH_MAX_TEXT_LEN / 2);
        assert_eq!(
            emoji_at_limit.encode_utf16().count(),
            TEXT_WIDTH_MAX_TEXT_LEN
        );
        assert!(should_cache_width(&emoji_at_limit));
        assert!(!should_cache_width(&format!("{emoji_at_limit}😀")));
        assert!(should_cache_width(&"字".repeat(TEXT_WIDTH_MAX_TEXT_LEN)));
        assert!(!should_cache_width(&"字".repeat(TEXT_WIDTH_MAX_TEXT_LEN + 1)));
        assert!(!should_cache_width(""));
    }

    #[test]
    fn width_cache_does_not_record_failed_measurements() {
        let cache = TextFormatCache::new(dwrite_factory());
        assert_eq!(cache.measure_text_width_px(96, 15.0, 400, ""), None);
        assert_eq!(cache.measure_text_width_px(96, f32::NAN, 400, "x"), None);
        assert_eq!(cache.measure_text_width_px(96, f32::INFINITY, 400, "x"), None);
        assert_eq!(cache.measure_text_width_px(96, 0.0, 400, "x"), None);
        assert_eq!(cache.measure_text_width_px(96, -1.0, 400, "x"), None);
        assert_eq!(cache.width_cache_len(), 0);
        let stats = cache.width_cache_stats();
        assert_eq!((stats.hits, stats.misses, stats.bypasses), (0, 0, 0));
        assert_eq!(cache.layout_len(), 0);
    }

    #[test]
    fn text_locale_normalizes_bcp47_and_offline_fallback_stacks() {
        assert_eq!(normalize_text_locale(None), "en-US");
        assert_eq!(normalize_text_locale(Some("")), "en-US");
        assert_eq!(normalize_text_locale(Some("ja-jp")), "ja-JP");
        assert_eq!(normalize_text_locale(Some("ja_JP")), "ja-JP");
        assert_eq!(normalize_text_locale(Some("JA")), "ja-JP");
        assert_eq!(normalize_text_locale(Some("en_us")), "en-US");
        assert_eq!(normalize_text_locale(Some("zh-cn")), "zh-CN");
        assert_eq!(normalize_text_locale(Some("zh_Hans_CN")), "zh-CN");
        assert_eq!(normalize_text_locale(Some("zh-Hant-TW")), "zh-TW");
        assert_eq!(normalize_text_locale(Some("zh-HK")), "zh-TW");
        assert_eq!(normalize_text_locale(Some("zh-SG")), "zh-CN");
        assert_eq!(normalize_text_locale(Some("fr-FR")), "en-US");
        assert_eq!(normalize_text_locale(Some("not a locale")), "en-US");

        let en = text_locale_font_fallbacks(Some("en-US"));
        let ja = text_locale_font_fallbacks(Some("ja-jp"));
        let zh = text_locale_font_fallbacks(Some("zh-cn"));
        let tw = text_locale_font_fallbacks(Some("zh-Hant-TW"));
        assert_eq!(en[0], "Segoe UI");
        assert_eq!(ja[0], "Yu Gothic UI");
        assert_eq!(ja[1], "Meiryo");
        assert_eq!(zh[0], "Microsoft YaHei UI");
        assert_eq!(tw[0], "Microsoft JhengHei UI");
        for stack in [en, ja, zh, tw] {
            for expected in [
                "Segoe UI",
                "Yu Gothic UI",
                "Meiryo",
                "Microsoft YaHei UI",
                "Microsoft JhengHei UI",
            ] {
                assert!(stack.contains(&expected), "locale stack missing {expected}");
            }
            assert!(stack.iter().all(|font| !font.contains("http") && !font.contains("://")));
        }
        assert_eq!(TextLocale::from_tag(Some("ja-JP")).bcp47(), "ja-JP");
        assert_eq!(TextLocale::from_tag(Some("ja-JP")).id(), 1);
        assert_eq!(TextLocale::from_id(1), TextLocale::JaJp);
        assert_eq!(TextLocale::from_id(9_999), TextLocale::EnUs);
    }

    #[test]
    fn text_format_key_locale_dimension_preserves_default_key() {
        let base = TextFormatKey::for_dpi(96);
        assert_eq!(base, TextFormatKey::new(96, 130, 400, 0, 0));
        assert_eq!(base.locale_id, DEFAULT_LOCALE_ID);
        assert_eq!(base.locale(), TextLocale::EnUs);
        assert_eq!(base.with_locale(Some("en-US")), base);
        assert_eq!(base.with_locale(Some("fr-FR")), base);
        let ja = base.with_locale(Some("ja-JP"));
        let zh = base.with_locale(Some("zh_cn"));
        let tw = base.with_locale(Some("zh-Hant-TW"));
        assert_ne!(ja, base);
        assert_ne!(zh, base);
        assert_ne!(tw, base);
        assert_ne!(ja, zh);
        assert_ne!(zh, tw);
        assert_eq!(ja.with_locale(Some("ja-jp")), ja);
        assert_eq!(TextFormatKey::for_locale(96, Some("zh-CN")), zh);
        assert_eq!(TextFormatKey::for_locale(96, None), base);
        assert!(std::mem::size_of::<TextFormatKey>() <= 32);
    }

    #[test]
    fn locale_style_keys_isolate_buckets_and_explicit_family_stays_distinct() {
        let cache = TextFormatCache::new(dwrite_factory());
        let default_style = TextStyleOverride::default();
        let en = cache.style_key_for_locale(96, default_style, None);
        let ja = cache.style_key_for_locale(96, default_style, Some("ja-JP"));
        let zh = cache.style_key_for_locale(96, default_style, Some("zh_cn"));
        let tw = cache.style_key_for_locale(96, default_style, Some("zh-Hant-TW"));
        assert_eq!(en, TextFormatKey::for_dpi(96));
        assert_eq!(ja.locale(), TextLocale::JaJp);
        assert_eq!(zh.locale(), TextLocale::ZhCn);
        assert_eq!(tw.locale(), TextLocale::ZhTw);
        assert_ne!(ja, en);
        assert_ne!(zh, ja);
        assert_ne!(tw, zh);
        // Invalid/unknown locale metadata leaves the default key untouched.
        assert_eq!(cache.style_key_for_locale(96, default_style, Some("xx-YY")), en);
        assert_eq!(canonical_text_locale(Some("ja-jp")), Some("ja-JP"));
        assert_eq!(canonical_text_locale(Some("xx-YY")), None);
        assert_eq!(canonical_text_locale(None), None);
        assert_eq!(canonical_text_locale(Some("  ")), None);
        // An explicit fontFamily remains an explicit interned family even when
        // a Japanese locale would otherwise choose Yu Gothic UI.
        let explicit = cache.style_key_for_locale(
            96,
            TextStyleOverride {
                family: Some("Consolas"),
                ..Default::default()
            },
            Some("ja-JP"),
        );
        assert_eq!(explicit.locale(), TextLocale::JaJp);
        assert_ne!(explicit.family_id, DEFAULT_FAMILY_ID);
        assert_ne!(explicit, ja);
        assert_eq!(
            effective_font_family(TextLocale::JaJp, explicit.family_id, &cache.families.borrow()),
            "Consolas"
        );
        assert!(cache.format_for_locale(96, None).is_some());
    }
    #[test]
    fn effective_font_family_selects_locale_primary_and_honours_explicit_family() {
        let mut families = FontFamilyRegistry::new();
        let default_family = DEFAULT_FAMILY_ID;
        assert_eq!(
            effective_font_family(TextLocale::EnUs, default_family, &families),
            "Segoe UI"
        );
        assert_eq!(
            effective_font_family(TextLocale::JaJp, default_family, &families),
            "Yu Gothic UI"
        );
        assert_eq!(
            effective_font_family(TextLocale::ZhCn, default_family, &families),
            "Microsoft YaHei UI"
        );
        assert_eq!(
            effective_font_family(TextLocale::ZhTw, default_family, &families),
            "Microsoft JhengHei UI"
        );
        let explicit = families.intern("Consolas");
        assert_eq!(
            effective_font_family(TextLocale::JaJp, explicit, &families),
            "Consolas"
        );
    }
}
