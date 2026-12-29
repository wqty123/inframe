//! Pure math primitives for adaptive, frameless ink readability (issue #237).
//!
//! This module consumes only sampled sRGB background colors (or precomputed
//! luminance) and returns suggested foreground/scrim values. It performs no I/O,
//! takes no locks, allocates nothing, starts no timers/threads, and never draws.
//! In particular these helpers must not be interpreted as a request to add a
//! border, card, popup or background box: callers use the returned alpha with the
//! existing borderless ink/compositing path only.
//!
//! APCA constants and equations follow SAPC-APCA 0.1.9 (G-4g, W3 reference) and
//! the WCAG piecewise sRGB transfer function is used for the separate relative
//! luminance helper. All float inputs fail open: invalid, NaN or out-of-range
//! values return zero contrast / no scrim and never panic.

/// APCA reference version implemented by the signed-Lc functions.
pub const APCA_VERSION: &str = "0.1.9";
/// Body-text target used by the convenience `suggest_*` helpers (signed |Lc|).
pub const APCA_BODY_TEXT_TARGET_LC: f32 = 75.0;
/// Large-text target used when a caller opts into the larger-text threshold.
pub const APCA_LARGE_TEXT_TARGET_LC: f32 = 60.0;
/// Default maximum scrim alpha: stay translucent/optical rather than a box.
pub const DEFAULT_SCRIM_MAX_ALPHA: f32 = 0.55;
/// Inclusive threshold of the sRGB EOTF (encoded channel domain).
pub const SRGB_LINEAR_THRESHOLD: f32 = 0.04045;

// APCA reference constants are evaluated in f64 to stay within 1e-3 Lc of
// the reference implementation; public values remain plain f32 (no allocation).
const APCA_MAIN_TRC: f64 = 2.4;
const APCA_R_CO: f64 = 0.2126729;
const APCA_G_CO: f64 = 0.7151522;
const APCA_B_CO: f64 = 0.0721750;
const APCA_NORM_BG: f64 = 0.56;
const APCA_NORM_TXT: f64 = 0.57;
const APCA_REV_TXT: f64 = 0.62;
const APCA_REV_BG: f64 = 0.65;
const APCA_BLK_THRS: f64 = 0.022;
const APCA_BLK_CLMP: f64 = 1.414;
const APCA_SCALE_BOW: f64 = 1.14;
const APCA_SCALE_WOB: f64 = 1.14;
const APCA_LO_BOW_OFFSET: f64 = 0.027;
const APCA_LO_WOB_OFFSET: f64 = 0.027;
const APCA_DELTA_Y_MIN: f64 = 0.0005;
const APCA_LO_CLIP: f64 = 0.1;

const SCRIM_DARK: [u8; 3] = [0, 0, 0];
const SCRIM_LIGHT: [u8; 3] = [255, 255, 255];
const SCRIM_SEARCH_STEPS: u32 = 24;

/// Polarity of a signed APCA Lc result.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum InkPolarity {
    /// Positive Lc: dark ink on a light background.
    DarkOnLight,
    /// Negative Lc: light ink on a dark background.
    LightOnDark,
}

impl InkPolarity {
    /// Classifies a signed APCA Lc value; zero/NaN has no polarity.
    pub fn from_lc(lc: f32) -> Option<Self> {
        if !lc.is_finite() || lc == 0.0 {
            return None;
        }
        Some(if lc > 0.0 { Self::DarkOnLight } else { Self::LightOnDark })
    }
}

/// Suggested foreground (ink) and scrim parameters for one sampled background.
///
/// `scrim_rgb`/`alpha` are optional optical suggestions: `alpha == 0.0` means no
/// scrim (keep the sampled background unchanged). The struct owns no resources
/// and is `Copy`; it carries no border/card/popup instruction.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ScrimPlan {
    /// Suggested ink color (currently pure black or pure white).
    pub ink_rgb: [u8; 3],
    /// Blend color used when `alpha > 0` (pure black or pure white).
    pub scrim_rgb: [u8; 3],
    /// Minimal sRGB-space blend alpha in `0.0..=1.0` (0.0 = no scrim).
    pub alpha: f32,
    /// Signed APCA Lc at `alpha` (positive = dark-on-light).
    pub contrast_lc: f32,
    /// Magnitude target used while choosing the plan.
    pub target_lc: f32,
    /// True when `|contrast_lc| >= target_lc` at the reported alpha.
    pub meets_target: bool,
}

impl ScrimPlan {
    /// Polarity of the planned ink/background pair (zero/NaN -> None).
    pub fn polarity(&self) -> Option<InkPolarity> {
        InkPolarity::from_lc(self.contrast_lc)
    }
}

/// Piecewise sRGB EOTF used for WCAG relative luminance.
///
/// `channel` is the encoded channel in `0.0..=1.0`. Finite values are clamped;
/// NaN/infinite values fail open to 0.0 (black, no contrast contribution).
#[inline]
pub fn srgb_channel_to_linear(channel: f32) -> f32 {
    if !channel.is_finite() {
        return 0.0;
    }
    let c = channel.clamp(0.0, 1.0);
    if c <= SRGB_LINEAR_THRESHOLD {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

/// WCAG-style linear-light relative luminance of an sRGB 8-bit color.
/// Uses the piecewise EOTF and 0.2126/0.7152/0.0722 coefficients.
#[inline]
pub fn relative_luminance(rgb: [u8; 3]) -> f32 {
    0.2126 * srgb_channel_to_linear(f32::from(rgb[0]) / 255.0)
        + 0.7152 * srgb_channel_to_linear(f32::from(rgb[1]) / 255.0)
        + 0.0722 * srgb_channel_to_linear(f32::from(rgb[2]) / 255.0)
}

fn apca_y_from_srgb_f32(rgb: [f32; 3]) -> Option<f64> {
    if !rgb.iter().all(|channel| channel.is_finite()) {
        return None;
    }
    let linear = |channel: f32| {
        let encoded = f64::from(channel.clamp(0.0, 255.0)) / 255.0;
        encoded.powf(APCA_MAIN_TRC)
    };
    Some(
        APCA_R_CO * linear(rgb[0])
            + APCA_G_CO * linear(rgb[1])
            + APCA_B_CO * linear(rgb[2]),
    )
}

fn apca_y_from_srgb_u8(rgb: [u8; 3]) -> f64 {
    let linear = |channel: u8| {
        let encoded = f64::from(channel) / 255.0;
        encoded.powf(APCA_MAIN_TRC)
    };
    APCA_R_CO * linear(rgb[0]) + APCA_G_CO * linear(rgb[1]) + APCA_B_CO * linear(rgb[2])
}

/// Raw APCA G-4g linear-light luminance Y for an 8-bit sRGB color.
/// (No black clamp here: `apca_contrast_from_luminance` applies it once.)
#[inline]
pub fn apca_srgb_y(rgb: [u8; 3]) -> f32 {
    apca_y_from_srgb_u8(rgb) as f32
}

#[inline]
fn apca_black_soft_clamp(y: f64) -> f64 {
    if y > APCA_BLK_THRS {
        y
    } else {
        y + (APCA_BLK_THRS - y).powf(APCA_BLK_CLMP)
    }
}

fn apca_contrast_from_luminance_f64(text_y: f64, background_y: f64) -> f64 {
    if !text_y.is_finite() || !background_y.is_finite() {
        return 0.0;
    }
    if text_y.min(background_y) < 0.0 || text_y.max(background_y) > 1.1 {
        return 0.0;
    }
    let text_y = apca_black_soft_clamp(text_y);
    let background_y = apca_black_soft_clamp(background_y);
    if (background_y - text_y).abs() < APCA_DELTA_Y_MIN {
        return 0.0;
    }
    let output = if background_y > text_y {
        let raw = (background_y.powf(APCA_NORM_BG) - text_y.powf(APCA_NORM_TXT))
            * APCA_SCALE_BOW;
        if raw < APCA_LO_CLIP { 0.0 } else { raw - APCA_LO_BOW_OFFSET }
    } else {
        let raw = (background_y.powf(APCA_REV_BG) - text_y.powf(APCA_REV_TXT))
            * APCA_SCALE_WOB;
        if raw > -APCA_LO_CLIP { 0.0 } else { raw + APCA_LO_WOB_OFFSET }
    };
    output * 100.0
}

/// Signed APCA Lc from two raw linear-light luminance values (0.0..=1.0).
///
/// Positive means dark text on a light background; negative means light text on
/// a dark background. Values outside the reference input guard, non-finite values
/// and near-equal luminances fail open to `0.0`.
pub fn apca_contrast_from_luminance(text_y: f32, background_y: f32) -> f32 {
    apca_contrast_from_luminance_f64(f64::from(text_y), f64::from(background_y)) as f32
}

/// Signed APCA Lc for floating-point sRGB channels in 0.0..=255.0.
/// Non-finite entries or luminance guard failures fail open to 0.0.
pub fn apca_contrast_f32(text_rgb: [f32; 3], background_rgb: [f32; 3]) -> f32 {
    let (Some(text_y), Some(background_y)) = (
        apca_y_from_srgb_f32(text_rgb),
        apca_y_from_srgb_f32(background_rgb),
    ) else {
        return 0.0;
    };
    apca_contrast_from_luminance_f64(text_y, background_y) as f32
}

/// Signed APCA Lc for two sampled 8-bit sRGB colors (text first, background second).
/// Positive = dark ink on light background; negative = light ink on dark background.
#[inline]
pub fn apca_contrast(text_rgb: [u8; 3], background_rgb: [u8; 3]) -> f32 {
    apca_contrast_from_luminance_f64(
        apca_y_from_srgb_u8(text_rgb),
        apca_y_from_srgb_u8(background_rgb),
    ) as f32
}

fn blend_srgb_continuous(background: [u8; 3], scrim: [u8; 3], alpha: f32) -> [f32; 3] {
    let a = alpha.clamp(0.0, 1.0);
    let inverse = 1.0 - a;
    [
        f32::from(background[0]) * inverse + f32::from(scrim[0]) * a,
        f32::from(background[1]) * inverse + f32::from(scrim[1]) * a,
        f32::from(background[2]) * inverse + f32::from(scrim[2]) * a,
    ]
}

/// sRGB-space alpha blend (rounded to 8-bit) for suggested scrims.
///
/// Alpha is clamped to 0..=1; non-finite alpha fails open to the unchanged
/// background (no scrim). The operation allocates nothing and has no side effects.
pub fn blend_srgb(background_rgb: [u8; 3], scrim_rgb: [u8; 3], alpha: f32) -> [u8; 3] {
    if !alpha.is_finite() {
        return background_rgb;
    }
    let blended = blend_srgb_continuous(background_rgb, scrim_rgb, alpha);
    [
        blended[0].round().clamp(0.0, 255.0) as u8,
        blended[1].round().clamp(0.0, 255.0) as u8,
        blended[2].round().clamp(0.0, 255.0) as u8,
    ]
}

fn contrast_with_scrim(text_rgb: [u8; 3], background_rgb: [u8; 3], scrim_rgb: [u8; 3], alpha: f32) -> f32 {
    let blended = blend_srgb_continuous(background_rgb, scrim_rgb, alpha);
    let ink = [f32::from(text_rgb[0]), f32::from(text_rgb[1]), f32::from(text_rgb[2])];
    apca_contrast_f32(ink, blended)
}

fn scrim_alpha_for_color(
    text_rgb: [u8; 3],
    background_rgb: [u8; 3],
    scrim_rgb: [u8; 3],
    target_lc: f32,
    max_alpha: f32,
) -> Option<f32> {
    let meets = |alpha: f32| {
        let lc = contrast_with_scrim(text_rgb, background_rgb, scrim_rgb, alpha);
        lc.is_finite() && lc.abs() >= target_lc
    };
    if meets(0.0) {
        return Some(0.0);
    }
    if max_alpha <= 0.0 || !meets(max_alpha) {
        return None;
    }
    let mut low = 0.0f32;
    let mut high = max_alpha;
    for _ in 0..SCRIM_SEARCH_STEPS {
        let middle = (low + high) * 0.5;
        if meets(middle) {
            high = middle;
        } else {
            low = middle;
        }
    }
    Some(high)
}

/// Minimal scrim alpha (0.0..=`max_alpha`) that reaches `target_lc` for given ink.
///
/// Both pure black and pure white scrim colors are tried and the smaller alpha is
/// returned. `None` on NaN/non-finite/negative inputs or when the target cannot be
/// reached within `max_alpha` (callers fail open to no scrim). `target_lc` is an
/// absolute APCA Lc magnitude; `target_lc <= 0` needs no scrim and returns 0.0.
pub fn try_adaptive_scrim_alpha(
    text_rgb: [u8; 3],
    background_rgb: [u8; 3],
    target_lc: f32,
    max_alpha: f32,
) -> Option<f32> {
    if !target_lc.is_finite() || !max_alpha.is_finite() || max_alpha < 0.0 {
        return None;
    }
    if target_lc <= 0.0 {
        return Some(0.0);
    }
    let max_alpha = max_alpha.min(1.0);
    let current = apca_contrast(text_rgb, background_rgb);
    if !current.is_finite() {
        return None;
    }
    if current.abs() >= target_lc {
        return Some(0.0);
    }
    let mut best: Option<f32> = None;
    for scrim_rgb in [SCRIM_DARK, SCRIM_LIGHT] {
        if let Some(alpha) = scrim_alpha_for_color(
            text_rgb, background_rgb, scrim_rgb, target_lc, max_alpha,
        ) {
            best = Some(best.map_or(alpha, |current_best| current_best.min(alpha)));
        }
    }
    best
}

/// Convenience wrapper returning `0.0` (no scrim) when invalid or unreachable.
/// Uses the translucent `DEFAULT_SCRIM_MAX_ALPHA` cap.
#[inline]
pub fn adaptive_scrim_alpha(text_rgb: [u8; 3], background_rgb: [u8; 3], target_lc: f32) -> f32 {
    try_adaptive_scrim_alpha(text_rgb, background_rgb, target_lc, DEFAULT_SCRIM_MAX_ALPHA)
        .unwrap_or(0.0)
}

fn normalized_target(target_lc: f32) -> f32 {
    if target_lc.is_finite() && target_lc > 0.0 {
        target_lc
    } else {
        APCA_BODY_TEXT_TARGET_LC
    }
}

fn plan_for_ink(
    background_rgb: [u8; 3],
    ink_rgb: [u8; 3],
    target_lc: f32,
    max_alpha: f32,
) -> ScrimPlan {
    let max_alpha = if max_alpha.is_finite() { max_alpha.clamp(0.0, 1.0) } else { 0.0 };
    let current = apca_contrast(ink_rgb, background_rgb);
    if current.is_finite() && current.abs() >= target_lc {
        let scrim_rgb = if current >= 0.0 { SCRIM_LIGHT } else { SCRIM_DARK };
        return ScrimPlan {
            ink_rgb, scrim_rgb, alpha: 0.0, contrast_lc: current,
            target_lc, meets_target: true,
        };
    }
    let mut best_alpha: Option<f32> = None;
    let mut best_scrim = SCRIM_DARK;
    let mut best_lc = current;
    for scrim_rgb in [SCRIM_DARK, SCRIM_LIGHT] {
        if let Some(alpha) = scrim_alpha_for_color(
            ink_rgb, background_rgb, scrim_rgb, target_lc, max_alpha,
        ) {
            if best_alpha.map_or(true, |old| alpha < old) {
                best_alpha = Some(alpha);
                best_scrim = scrim_rgb;
                best_lc = contrast_with_scrim(ink_rgb, background_rgb, scrim_rgb, alpha);
            }
        }
    }
    if let Some(alpha) = best_alpha {
        return ScrimPlan {
            ink_rgb, scrim_rgb: best_scrim, alpha, contrast_lc: best_lc,
            target_lc, meets_target: true,
        };
    }
    // Target not reachable within the alpha cap: report the strongest allowed
    // option without pretending it met the target. Alpha stays capped so callers
    // never fall back to an opaque box.
    let mut best_attempt_scrim = SCRIM_DARK;
    let mut best_attempt_lc = current;
    for scrim_rgb in [SCRIM_DARK, SCRIM_LIGHT] {
        let lc = contrast_with_scrim(ink_rgb, background_rgb, scrim_rgb, max_alpha);
        if lc.is_finite() && lc.abs() > best_attempt_lc.abs() {
            best_attempt_scrim = scrim_rgb;
            best_attempt_lc = lc;
        }
    }
    ScrimPlan {
        ink_rgb, scrim_rgb: best_attempt_scrim, alpha: max_alpha,
        contrast_lc: best_attempt_lc, target_lc, meets_target: false,
    }
}

/// Scrim plan for a caller-provided ink (e.g. the existing `--l1-ink-rgb`).
/// `target_lc` NaN/non-positive falls back to `APCA_BODY_TEXT_TARGET_LC`.
pub fn scrim_plan(background_rgb: [u8; 3], ink_rgb: [u8; 3], target_lc: f32) -> ScrimPlan {
    plan_for_ink(
        background_rgb,
        ink_rgb,
        normalized_target(target_lc),
        DEFAULT_SCRIM_MAX_ALPHA,
    )
}

/// Chooses pure black or pure white ink with the larger |APCA Lc| for this background.
pub fn suggest_ink_rgb(background_rgb: [u8; 3]) -> [u8; 3] {
    if apca_contrast(SCRIM_DARK, background_rgb).abs()
        >= apca_contrast(SCRIM_LIGHT, background_rgb).abs()
    {
        SCRIM_DARK
    } else {
        SCRIM_LIGHT
    }
}

/// Suggests foreground ink plus minimal translucent scrim for a sampled background.
///
/// Pure black and pure white ink candidates are compared; the plan requiring the
/// smaller scrim alpha wins when it meets `target_lc`, otherwise the stronger
/// contrast wins with `meets_target == false`. `target_lc` NaN/non-positive falls
/// back to `APCA_BODY_TEXT_TARGET_LC`; the alpha never exceeds
/// `DEFAULT_SCRIM_MAX_ALPHA`, so the suggestion stays borderless/optical.
pub fn suggest_ink_and_scrim(background_rgb: [u8; 3], target_lc: f32) -> ScrimPlan {
    let target = normalized_target(target_lc);
    let dark = plan_for_ink(background_rgb, SCRIM_DARK, target, DEFAULT_SCRIM_MAX_ALPHA);
    let light = plan_for_ink(background_rgb, SCRIM_LIGHT, target, DEFAULT_SCRIM_MAX_ALPHA);
    let choose_light = match (dark.meets_target, light.meets_target) {
        (true, true) => light.alpha < dark.alpha
            || (light.alpha == dark.alpha
                && light.contrast_lc.abs() > dark.contrast_lc.abs()),
        (true, false) => false,
        (false, true) => true,
        (false, false) => light.contrast_lc.abs() > dark.contrast_lc.abs(),
    };
    if choose_light { light } else { dark }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f32, b: f32, tolerance: f32) {
        assert!((a - b).abs() <= tolerance, "expected {b} ±{tolerance}, got {a}");
    }

    #[test]
    fn srgb_linearization_boundary_and_wcag_luminance() {
        assert_eq!(srgb_channel_to_linear(0.0), 0.0);
        assert_eq!(srgb_channel_to_linear(1.0), 1.0);
        assert_eq!(srgb_channel_to_linear(-0.5), 0.0);
        assert_eq!(srgb_channel_to_linear(2.0), 1.0);
        assert_eq!(srgb_channel_to_linear(f32::NAN), 0.0);
        assert_eq!(srgb_channel_to_linear(f32::INFINITY), 0.0);
        close(
            srgb_channel_to_linear(SRGB_LINEAR_THRESHOLD),
            SRGB_LINEAR_THRESHOLD / 12.92,
            1e-7,
        );
        let above = 0.04046f32;
        close(
            srgb_channel_to_linear(above),
            ((above + 0.055) / 1.055).powf(2.4),
            1e-7,
        );
        // The 8-bit EOTF boundary sits between encoded 10/255 and 11/255.
        let ten = 10.0 / 255.0;
        let eleven = 11.0 / 255.0;
        assert_eq!(srgb_channel_to_linear(ten), ten / 12.92);
        assert_eq!(srgb_channel_to_linear(eleven), ((eleven + 0.055) / 1.055).powf(2.4));
        assert!(srgb_channel_to_linear(eleven) > srgb_channel_to_linear(ten));
        assert_eq!(relative_luminance([0, 0, 0]), 0.0);
        close(relative_luminance([255, 255, 255]), 1.0, 1e-6);
        close(relative_luminance([255, 0, 0]), 0.2126, 1e-6);
        close(relative_luminance([0, 255, 0]), 0.7152, 1e-6);
        close(relative_luminance([0, 0, 255]), 0.0722, 1e-6);
        close(relative_luminance([128, 128, 128]), 0.2158605, 1e-5);
    }

    #[test]
    fn apca_0_1_9_g4g_reference_vectors_and_polarity() {
        // Reference values from the SAPC-APCA 0.1.9 G-4g algorithm.
        close(apca_contrast([0x88, 0x88, 0x88], [255, 255, 255]), 63.05647, 0.01);
        close(apca_contrast([255, 255, 255], [0x88, 0x88, 0x88]), -68.54146, 0.01);
        close(apca_contrast([0x11, 0x22, 0x33], [0xDD, 0xEE, 0xFF]), 91.66831, 0.01);
        close(apca_contrast([0xDD, 0xEE, 0xFF], [0x11, 0x22, 0x33]), -93.06770, 0.01);
        close(apca_contrast([0, 0, 0], [255, 255, 255]), 106.04067, 0.01);
        close(apca_contrast([255, 255, 255], [0, 0, 0]), -107.88473, 0.01);
        assert_eq!(apca_contrast([0, 0, 0], [0, 0, 0]), 0.0);
        assert_eq!(apca_contrast([255, 255, 255], [255, 255, 255]), 0.0);
        assert_eq!(InkPolarity::from_lc(10.0), Some(InkPolarity::DarkOnLight));
        assert_eq!(InkPolarity::from_lc(-10.0), Some(InkPolarity::LightOnDark));
        assert_eq!(InkPolarity::from_lc(0.0), None);
        assert_eq!(InkPolarity::from_lc(f32::NAN), None);
    }

    #[test]
    fn apca_and_scrim_float_inputs_fail_open_on_nan_extremes() {
        assert_eq!(apca_contrast_from_luminance(f32::NAN, 0.5), 0.0);
        assert_eq!(apca_contrast_from_luminance(0.5, f32::NAN), 0.0);
        assert_eq!(apca_contrast_from_luminance(f32::INFINITY, 0.5), 0.0);
        assert_eq!(apca_contrast_from_luminance(-0.01, 0.5), 0.0);
        assert_eq!(apca_contrast_from_luminance(1.11, 0.5), 0.0);
        assert_eq!(apca_contrast_from_luminance(0.2, 0.2001), 0.0);
        assert_eq!(apca_contrast_f32([f32::NAN, 0.0, 0.0], [255.0; 3]), 0.0);
        assert_eq!(apca_contrast_f32([0.0; 3], [f32::NAN, 255.0, 0.0]), 0.0);
        assert!(apca_contrast_f32([f32::MAX, f32::MIN, 0.0], [0.0; 3]).is_finite());
        assert!(apca_contrast_f32([-1.0e30, 1.0e30, 0.0], [0.0; 3]).is_finite());
        assert_eq!(blend_srgb([10, 20, 30], [0, 0, 0], f32::NAN), [10, 20, 30]);
        assert_eq!(blend_srgb([10, 20, 30], [0, 0, 0], -1.0), [10, 20, 30]);
        assert_eq!(blend_srgb([10, 20, 30], [0, 0, 0], 2.0), [0, 0, 0]);
        assert_eq!(blend_srgb([0, 0, 0], [255, 255, 255], 0.5), [128, 128, 128]);
        assert_eq!(try_adaptive_scrim_alpha([255; 3], [128; 3], f32::NAN, 0.55), None);
        assert_eq!(try_adaptive_scrim_alpha([255; 3], [128; 3], 75.0, f32::NAN), None);
        assert_eq!(try_adaptive_scrim_alpha([255; 3], [128; 3], 75.0, f32::INFINITY), None);
        assert_eq!(adaptive_scrim_alpha([255; 3], [128; 3], f32::NAN), 0.0);
        let clamped = try_adaptive_scrim_alpha([255; 3], [128; 3], 75.0, 2.0).unwrap();
        assert!(clamped.is_finite() && clamped <= 1.0);
        assert_eq!(try_adaptive_scrim_alpha([255; 3], [128; 3], 0.0, 0.55), Some(0.0));
        let unknown = suggest_ink_and_scrim([128; 3], f32::NAN);
        assert!(unknown.alpha.is_finite() && unknown.alpha >= 0.0 && unknown.alpha <= DEFAULT_SCRIM_MAX_ALPHA);
        assert_eq!(unknown.target_lc, APCA_BODY_TEXT_TARGET_LC);
        let impossible = suggest_ink_and_scrim([128; 3], 1_000.0);
        assert!(!impossible.meets_target);
        assert!(impossible.alpha.is_finite() && impossible.alpha <= DEFAULT_SCRIM_MAX_ALPHA);
        let invalid_target = scrim_plan([255; 3], [0; 3], f32::NEG_INFINITY);
        assert_eq!(invalid_target.target_lc, APCA_BODY_TEXT_TARGET_LC);
        assert_eq!(invalid_target.alpha, 0.0);
    }

    #[test]
    fn adaptive_scrim_alpha_pure_white_black_and_mid_gray() {
        let white = suggest_ink_and_scrim([255; 3], APCA_BODY_TEXT_TARGET_LC);
        assert_eq!(white.ink_rgb, [0, 0, 0]);
        assert_eq!(white.alpha, 0.0);
        assert!(white.meets_target);
        assert!(white.contrast_lc > 100.0);
        assert_eq!(white.polarity(), Some(InkPolarity::DarkOnLight));

        let black = suggest_ink_and_scrim([0; 3], APCA_BODY_TEXT_TARGET_LC);
        assert_eq!(black.ink_rgb, [255, 255, 255]);
        assert_eq!(black.alpha, 0.0);
        assert!(black.meets_target);
        assert!(black.contrast_lc < -100.0);
        assert_eq!(black.polarity(), Some(InkPolarity::LightOnDark));

        let gray = suggest_ink_and_scrim([128; 3], APCA_BODY_TEXT_TARGET_LC);
        assert_eq!(gray.ink_rgb, [255, 255, 255]);
        assert!(gray.alpha > 0.0 && gray.alpha <= DEFAULT_SCRIM_MAX_ALPHA);
        assert!(gray.meets_target);
        assert!(gray.contrast_lc.abs() >= 75.0);
        let alpha = try_adaptive_scrim_alpha([255; 3], [128; 3], 75.0, 0.55).unwrap();
        close(alpha, 0.0434, 0.001);
        close(adaptive_scrim_alpha([255; 3], [128; 3], 75.0), alpha, 1e-6);
        assert!(try_adaptive_scrim_alpha([255; 3], [128; 3], 75.0, 0.0).is_none());
        assert!(try_adaptive_scrim_alpha([255; 3], [128; 3], 1_000.0, 0.55).is_none());
        // More scrim is never required for a weaker target than a stronger one.
        let mild = try_adaptive_scrim_alpha([255; 3], [128; 3], 60.0, 0.55).unwrap();
        assert!(mild <= alpha);
    }

    #[test]
    fn high_saturation_backgrounds_meet_target_without_over_alpha() {
        let cases: &[([u8; 3], [u8; 3], bool)] = &[
            ([255, 0, 0], [255, 255, 255], true),
            ([0, 255, 0], [0, 0, 0], false),
            ([0, 0, 255], [255, 255, 255], false),
            ([255, 255, 0], [0, 0, 0], false),
            ([0, 255, 255], [0, 0, 0], false),
            ([255, 0, 255], [255, 255, 255], true),
            ([255, 128, 0], [255, 255, 255], true),
        ];
        for &(background, expected_ink, needs_scrim) in cases {
            let plan = suggest_ink_and_scrim(background, APCA_BODY_TEXT_TARGET_LC);
            assert_eq!(plan.ink_rgb, expected_ink, "background {background:?}");
            assert!(plan.meets_target, "background {background:?} lc {}", plan.contrast_lc);
            assert!(plan.contrast_lc.is_finite());
            assert!(plan.contrast_lc.abs() >= APCA_BODY_TEXT_TARGET_LC - 1e-3);
            assert!(plan.alpha >= 0.0 && plan.alpha <= DEFAULT_SCRIM_MAX_ALPHA);
            if needs_scrim {
                assert!(plan.alpha > 0.0, "background {background:?}");
                assert_ne!(plan.scrim_rgb, expected_ink);
            } else {
                assert_eq!(plan.alpha, 0.0, "background {background:?}");
            }
            // Re-evaluating the reported plan with the helper confirms its sign.
            assert_eq!(plan.polarity(), InkPolarity::from_lc(plan.contrast_lc));
        }
    }

    #[test]
    fn custom_host_ink_and_scrim_plan_are_borderless_parameters_only() {
        let light_ink = [242, 247, 255];
        let plan = scrim_plan([255, 128, 0], light_ink, APCA_BODY_TEXT_TARGET_LC);
        assert_eq!(plan.ink_rgb, light_ink);
        assert!(plan.alpha > 0.0 && plan.alpha <= DEFAULT_SCRIM_MAX_ALPHA);
        assert!(plan.meets_target);
        assert!(plan.contrast_lc < 0.0);
        assert_eq!(plan.polarity(), Some(InkPolarity::LightOnDark));
        assert_eq!(plan.scrim_rgb, [0, 0, 0]);
        // A dark-ink request on white needs no scrim at all.
        let dark_ink = [22, 28, 38];
        let clean = scrim_plan([255; 3], dark_ink, APCA_BODY_TEXT_TARGET_LC);
        assert_eq!(clean.alpha, 0.0);
        assert!(clean.meets_target);
        assert_eq!(clean.polarity(), Some(InkPolarity::DarkOnLight));
        // Larger-text target is deliberately weaker, never stronger.
        let large = scrim_plan([128; 3], [255; 3], APCA_LARGE_TEXT_TARGET_LC);
        let body = scrim_plan([128; 3], [255; 3], APCA_BODY_TEXT_TARGET_LC);
        assert!(large.alpha <= body.alpha);
        assert!(large.meets_target && body.meets_target);
    }
}
