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

    #[test]
    fn p4_clean_backdrop_solid_median_trims_2px_aa_halo() {
        let w = 64u32;
        let h = 64u32;
        let stride = (w * 4) as usize;
        // Pure warm paper background (RGB 246, 244, 238).
        let mut bgra = vec![0u8; stride * h as usize];
        for px in bgra.chunks_exact_mut(4) {
            px[0] = 238; px[1] = 244; px[2] = 246; px[3] = 255;
        }
        // Contaminate target bbox [20..44, 20..44] + 1px AA halo around it.
        for y in 19..45 {
            for x in 19..45 {
                let off = y * stride + x * 4;
                bgra[off] = 10; bgra[off + 1] = 10; bgra[off + 2] = 10;
            }
        }
        let res = synthesize_clean_backdrop(&bgra, w, h, stride, (20, 20, 24, 24), false).unwrap();
        assert_eq!(res.method, BackdropMethod::SolidMedian);
        assert_eq!(res.rmse_255, 0.0);
        assert_eq!(res.inlier_rate, 1.0);
        assert_eq!(&res.patch_bgra[0..4], &[238, 244, 246, 255]);
    }

    #[test]
    fn p4_clean_backdrop_plane_fit_reconstructs_linear_gradient() {
        let w = 80u32;
        let h = 80u32;
        let stride = (w * 4) as usize;
        let mut bgra = vec![0u8; stride * h as usize];
        for y in 0..h {
            for x in 0..w {
                let off = (y as usize) * stride + (x as usize) * 4;
                let r = (40.0 + x as f32 * 2.0) as u8;
                let g = (80.0 + y as f32 * 1.5) as u8;
                let b = (200.0 - x as f32 * 1.0) as u8;
                bgra[off] = b; bgra[off + 1] = g; bgra[off + 2] = r; bgra[off + 3] = 255;
            }
        }
        let res = synthesize_clean_backdrop(&bgra, w, h, stride, (24, 24, 32, 32), false).unwrap();
        assert_eq!(res.method, BackdropMethod::LinearPlane);
        assert!(res.rmse_255 < BACKDROP_PLANE_RMSE_MAX_255);
        assert!(res.inlier_rate > BACKDROP_PLANE_INLIER_MIN);
        // Check center pixel (40, 40) -> local (16, 16)
        let center_off = (16 * 32 + 16) * 4;
        assert!(res.patch_bgra[center_off + 2].abs_diff(120) <= 1);
        assert!(res.patch_bgra[center_off + 1].abs_diff(140) <= 1);
        assert!(res.patch_bgra[center_off].abs_diff(160) <= 1);
    }

    #[test]
    fn p4_clean_backdrop_periodic_texture_and_ghost_fallback_no_lama() {
        let w = 96u32;
        let h = 96u32;
        let stride = (w * 4) as usize;
        // Checkerboard with exact period 16px (8px bright, 8px dark).
        let mut tex = vec![0u8; stride * h as usize];
        for y in 0..h {
            for x in 0..w {
                let off = (y as usize) * stride + (x as usize) * 4;
                let v = if ((x / 8) + (y / 8)) % 2 == 0 { 220u8 } else { 120u8 };
                tex[off] = v; tex[off + 1] = v; tex[off + 2] = v; tex[off + 3] = 255;
            }
        }
        // When T0 did NOT flag texture, falls back cleanly to GhostSlotFallback (no LaMa).
        let non_tex = synthesize_clean_backdrop(&tex, w, h, stride, (32, 32, 24, 24), false).unwrap();
        assert_eq!(non_tex.method, BackdropMethod::GhostSlotFallback);
        assert!(non_tex.patch_bgra.is_empty());

        // When T0 flagged texture, detects period 16 and synthesizes periodic patch.
        let syn = synthesize_clean_backdrop(&tex, w, h, stride, (32, 32, 24, 24), true).unwrap();
        assert_eq!(syn.method, BackdropMethod::PeriodicTexture);
        assert!(syn.autocorr_peak >= BACKDROP_TEXTURE_AUTOCORR_MIN);
        assert!(syn.period_px.is_some());
        assert_eq!(syn.patch_bgra.len(), 24 * 24 * 4);
    }

    #[test]
    fn periodic_texture_samples_near_bbox_and_respects_deadline() {
        // Real-window-like frame: distinct bright red chrome near (0,0),
        // neutral grayscale 16px checkerboard texture around bbox (104, 104, 24, 24).
        let (w, h) = (160u32, 160u32);
        let stride = (w as usize) * 4;
        let mut frame = vec![0u8; stride * (h as usize)];
        for y in 0..h {
            for x in 0..w {
                let off = (y as usize) * stride + (x as usize) * 4;
                if x < 32 && y < 32 {
                    // Distinct window chrome at top-left (BGR = 0, 0, 255).
                    frame[off] = 0;
                    frame[off + 1] = 0;
                    frame[off + 2] = 255;
                    frame[off + 3] = 255;
                } else {
                    let v = if ((x / 8) + (y / 8)) % 2 == 0 { 220u8 } else { 120u8 };
                    frame[off] = v;
                    frame[off + 1] = v;
                    frame[off + 2] = v;
                    frame[off + 3] = 255;
                }
            }
        }
        let syn = synthesize_clean_backdrop(&frame, w, h, stride, (104, 104, 24, 24), true).unwrap();
        assert_eq!(syn.method, BackdropMethod::PeriodicTexture);
        // Must sample the surrounding grayscale checkerboard, NOT the red chrome at (0,0).
        for px in syn.patch_bgra.chunks_exact(4) {
            assert_eq!(px[0], px[1], "sampled red chrome instead of grayscale texture");
            assert_eq!(px[1], px[2], "sampled red chrome instead of grayscale texture");
        }

        // Expired deadline must fail closed (return None) inside best_1d_period.
        let gray = vec![128.0f32; 64 * 64];
        let expired = Instant::now() - std::time::Duration::from_millis(BACKDROP_TEXTURE_BUDGET_MS + 5);
        assert_eq!(
            best_1d_period(&gray, 64, 64, true, expired, BACKDROP_TEXTURE_BUDGET_MS),
            None
        );
    }

    #[test]
    fn p4_backdrop_method_wire_names_are_stable() {
        assert_eq!(BackdropMethod::SolidMedian.as_str(), "solid_median");
        assert_eq!(BackdropMethod::LinearPlane.as_str(), "linear_plane");
        assert_eq!(BackdropMethod::PeriodicTexture.as_str(), "periodic_texture");
        assert_eq!(BackdropMethod::GhostSlotFallback.as_str(), "ghost_slot_fallback");
    }
}

// ---- #374 P-4: v1 Clean Backdrop Synthesis (no LaMa) ----
//
// Supports only two deterministic CPU paths before falling back explicitly to a
// frosted/dimmed dashed ghost slot:
// 1) Solid median / least-squares RGB plane fit (target <1 ms CPU, 待实测).
// 2) Periodic texture synthesis via normalized autocorrelation (target 5-80 ms
//    CPU, 待实测; aborts at 80 ms budget or peak < 0.55).

use std::time::Instant;

/// Outer sampling ring width (px) around target bbox.
pub const BACKDROP_RING_OUTER_PX: u32 = 8;
/// Inner halo trim (px) excluded to reject AA / ClearType text fringe.
pub const BACKDROP_RING_TRIM_PX: u32 = 2;
/// Max channel IQR below which background is treated as flat solid color.
pub const BACKDROP_FLAT_IQR_THRESHOLD: u8 = 4;
/// Normalized residual ceiling for RGB plane fit (`RMSE < 6/255`).
pub const BACKDROP_PLANE_RMSE_MAX_255: f32 = 6.0;
/// Required inlier fraction (`> 80%`) for RGB plane fit acceptance.
pub const BACKDROP_PLANE_INLIER_MIN: f32 = 0.80;
/// Minimum autocorrelation peak (`>= 0.55`) to accept periodic texture synthesis.
pub const BACKDROP_TEXTURE_AUTOCORR_MIN: f32 = 0.55;
/// Search bounds for dominant texture period `(Px, Py)` in pixels.
pub const BACKDROP_TEXTURE_MIN_PERIOD_PX: u32 = 8;
pub const BACKDROP_TEXTURE_MAX_PERIOD_PX: u32 = 128;
/// Linear edge feathering width (px) for synthesized texture patches.
pub const BACKDROP_TEXTURE_FEATHER_PX: u32 = 4;
/// Hard CPU budget (ms) for periodic texture synthesis before fallback.
pub const BACKDROP_TEXTURE_BUDGET_MS: u64 = 80;
/// Bounded surrounding margin (px) around `bbox` for periodic-texture autocorrelation.
pub const BACKDROP_TEXTURE_ROI_MARGIN_PX: u32 = 128;
/// Hard ceiling on ROI width/height (px) so large bboxes stay CPU-bounded.
pub const BACKDROP_TEXTURE_MAX_ROI_DIM_PX: u32 = 512;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackdropMethod {
    SolidMedian,
    LinearPlane,
    PeriodicTexture,
    /// Explicit v1 fallback (frosted/dimmed + dashed outline placeholder; no LaMa).
    GhostSlotFallback,
}

impl BackdropMethod {
    /// Stable camel-to-snake wire name for `layer1.backdrop.synthesize` responses.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SolidMedian => "solid_median",
            Self::LinearPlane => "linear_plane",
            Self::PeriodicTexture => "periodic_texture",
            Self::GhostSlotFallback => "ghost_slot_fallback",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CleanBackdropResult {
    pub method: BackdropMethod,
    pub width: u32,
    pub height: u32,
    /// Synthesized BGRA patch (`width * height * 4`), empty on `GhostSlotFallback`.
    pub patch_bgra: Vec<u8>,
    /// Plane-fit normalized residual on `0..=255` scale (0 for solid median).
    pub rmse_255: f32,
    /// Fraction of ring samples within `6/255` residual.
    pub inlier_rate: f32,
    /// Detected texture period `(px, py)` when `method == PeriodicTexture`.
    pub period_px: Option<(u32, u32)>,
    /// Peak normalized autocorrelation score `[0, 1]`.
    pub autocorr_peak: f32,
    pub elapsed_us: u64,
}

struct RingSample {
    x: f64,
    y: f64,
    rgb: [u8; 3],
}

fn channel_iqr(mut vals: Vec<u8>) -> u8 {
    if vals.is_empty() {
        return 0;
    }
    vals.sort_unstable();
    let q1 = vals[vals.len() / 4];
    let q3 = vals[(vals.len() * 3) / 4];
    q3.saturating_sub(q1)
}

fn channel_median(mut vals: Vec<u8>) -> u8 {
    if vals.is_empty() {
        return 0;
    }
    vals.sort_unstable();
    vals[vals.len() / 2]
}

/// Solve 3x3 symmetric linear system `A * [a, b, c]^T = rhs` via Gaussian elimination.
fn solve_3x3(mut a: [[f64; 3]; 3], mut rhs: [f64; 3]) -> Option<[f64; 3]> {
    for col in 0..3 {
        let mut pivot = col;
        let mut best = a[col][col].abs();
        for row in (col + 1)..3 {
            let v = a[row][col].abs();
            if v > best {
                best = v;
                pivot = row;
            }
        }
        if best < 1e-9 {
            return None;
        }
        if pivot != col {
            a.swap(col, pivot);
            rhs.swap(col, pivot);
        }
        let diag = a[col][col];
        for row in (col + 1)..3 {
            let factor = a[row][col] / diag;
            for k in col..3 {
                a[row][k] -= factor * a[col][k];
            }
            rhs[row] -= factor * rhs[col];
        }
    }
    let mut x = [0.0f64; 3];
    for row in (0..3).rev() {
        let mut sum = rhs[row];
        for k in (row + 1)..3 {
            sum -= a[row][k] * x[k];
        }
        x[row] = sum / a[row][row];
    }
    if x.iter().all(|v| v.is_finite()) {
        Some(x)
    } else {
        None
    }
}

fn fit_channel_plane(samples: &[RingSample], ch: usize) -> Option<[f64; 3]> {
    let mut sxx = 0.0;
    let mut sxy = 0.0;
    let mut sx = 0.0;
    let mut syy = 0.0;
    let mut sy = 0.0;
    let sn = samples.len() as f64;
    let mut sxz = 0.0;
    let mut syz = 0.0;
    let mut sz = 0.0;
    for s in samples {
        let z = f64::from(s.rgb[ch]);
        sxx += s.x * s.x;
        sxy += s.x * s.y;
        sx += s.x;
        syy += s.y * s.y;
        sy += s.y;
        sxz += s.x * z;
        syz += s.y * z;
        sz += z;
    }
    let mat = [[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, sn]];
    solve_3x3(mat, [sxz, syz, sz])
}

/// Compute a bounded surrounding ROI `(rx, ry, rw, rh)` around `bbox` for texture autocorrelation.
fn compute_texture_roi(
    frame_w: u32,
    frame_h: u32,
    bbox: (u32, u32, u32, u32),
) -> (u32, u32, u32, u32) {
    let (bx, by, bw, bh) = bbox;
    let margin = BACKDROP_TEXTURE_ROI_MARGIN_PX;
    let x0 = bx.saturating_sub(margin);
    let y0 = by.saturating_sub(margin);
    let x1 = bx.saturating_add(bw).saturating_add(margin).min(frame_w);
    let y1 = by.saturating_add(bh).saturating_add(margin).min(frame_h);
    let max_dim = BACKDROP_TEXTURE_MAX_ROI_DIM_PX;
    let rw = x1.saturating_sub(x0).min(max_dim);
    let rh = y1.saturating_sub(y0).min(max_dim);
    let rx = if x1.saturating_sub(x0) > max_dim {
        bx.saturating_add(bw / 2)
            .saturating_sub(max_dim / 2)
            .min(frame_w.saturating_sub(max_dim))
    } else {
        x0
    };
    let ry = if y1.saturating_sub(y0) > max_dim {
        by.saturating_add(bh / 2)
            .saturating_sub(max_dim / 2)
            .min(frame_h.saturating_sub(max_dim))
    } else {
        y0
    };
    (rx, ry, rw, rh)
}

/// Select a valid `(tile_x, tile_y)` origin for a `(px, py)` sample tile inside `roi`,
/// preferring regions immediately adjacent to (and outside) `bbox`.
fn choose_texture_tile_origin(
    roi: (u32, u32, u32, u32),
    bbox: (u32, u32, u32, u32),
    px: u32,
    py: u32,
) -> (u32, u32) {
    let (rx, ry, rw, rh) = roi;
    let roi_x1 = rx.saturating_add(rw);
    let roi_y1 = ry.saturating_add(rh);
    let (bx, by, bw, bh) = bbox;
    let bx1 = bx.saturating_add(bw);
    let by1 = by.saturating_add(bh);

    if bx >= rx.saturating_add(px) && rh >= py {
        return (bx - px, by.clamp(ry, roi_y1.saturating_sub(py)));
    }
    if bx1.saturating_add(px) <= roi_x1 && rh >= py {
        return (bx1, by.clamp(ry, roi_y1.saturating_sub(py)));
    }
    if by >= ry.saturating_add(py) && rw >= px {
        return (bx.clamp(rx, roi_x1.saturating_sub(px)), by - py);
    }
    if by1.saturating_add(py) <= roi_y1 && rw >= px {
        return (bx.clamp(rx, roi_x1.saturating_sub(px)), by1);
    }
    (rx, ry)
}

/// Find dominant 1D autocorrelation period in `[min_p, max_p]` for a grayscale patch.
/// Returns `None` if `start.elapsed()` exceeds `budget_ms`.
fn best_1d_period(
    gray: &[f32],
    w: usize,
    h: usize,
    along_x: bool,
    start: Instant,
    budget_ms: u64,
) -> Option<(u32, f32)> {
    if (start.elapsed().as_millis() as u64) > budget_ms {
        return None;
    }
    if w == 0 || h == 0 {
        return Some((0, 0.0));
    }
    let mean: f32 = gray.iter().sum::<f32>() / gray.len() as f32;
    let var: f32 = gray.iter().map(|&v| (v - mean) * (v - mean)).sum();
    if var < 1e-3 {
        return Some((0, 0.0));
    }
    let max_dim = if along_x { w } else { h };
    let max_p = (BACKDROP_TEXTURE_MAX_PERIOD_PX as usize).min(max_dim / 2);
    let min_p = BACKDROP_TEXTURE_MIN_PERIOD_PX as usize;
    if max_p < min_p {
        return Some((0, 0.0));
    }
    let mut best_p = 0u32;
    let mut best_score = 0.0f32;
    for p in min_p..=max_p {
        if (start.elapsed().as_millis() as u64) > budget_ms {
            return None;
        }
        let mut acc = 0.0f32;
        let mut norm_a = 0.0f32;
        let mut norm_b = 0.0f32;
        if along_x {
            for y in 0..h {
                let row = y * w;
                for x in 0..(w - p) {
                    let a = gray[row + x] - mean;
                    let b = gray[row + x + p] - mean;
                    acc += a * b;
                    norm_a += a * a;
                    norm_b += b * b;
                }
            }
        } else {
            for y in 0..(h - p) {
                let row_a = y * w;
                let row_b = (y + p) * w;
                for x in 0..w {
                    let a = gray[row_a + x] - mean;
                    let b = gray[row_b + x] - mean;
                    acc += a * b;
                    norm_a += a * a;
                    norm_b += b * b;
                }
            }
        }
        let denom = (norm_a * norm_b).sqrt();
        if denom > 1e-6 {
            let score = acc / denom;
            if score > best_score {
                best_score = score;
                best_p = p as u32;
            }
        }
    }
    Some((best_p, best_score))
}

/// Synthesize a v1 clean backdrop patch for `bbox = (x, y, bw, bh)` without `LaMa`.
/// Falls back cleanly to `BackdropMethod::GhostSlotFallback` whenever fitting gates fail.
pub fn synthesize_clean_backdrop(
    bgra: &[u8],
    frame_w: u32,
    frame_h: u32,
    stride_bytes: usize,
    bbox: (u32, u32, u32, u32),
    is_texture_tile: bool,
) -> Option<CleanBackdropResult> {
    let start = Instant::now();
    let (bx, by, bw, bh) = bbox;
    if frame_w == 0 || frame_h == 0 || bw == 0 || bh == 0 {
        return None;
    }
    if stride_bytes < (frame_w as usize).saturating_mul(4)
        || bgra.len() < stride_bytes.saturating_mul(frame_h as usize)
    {
        return None;
    }
    if bx.saturating_add(bw) > frame_w || by.saturating_add(bh) > frame_h {
        return None;
    }

    // 1. Gather outer +8px sampling ring excluding inner 2px AA/text halo.
    let ox0 = bx.saturating_sub(BACKDROP_RING_OUTER_PX);
    let oy0 = by.saturating_sub(BACKDROP_RING_OUTER_PX);
    let ox1 = bx.saturating_add(bw).saturating_add(BACKDROP_RING_OUTER_PX).min(frame_w);
    let oy1 = by.saturating_add(bh).saturating_add(BACKDROP_RING_OUTER_PX).min(frame_h);
    let tx0 = bx.saturating_sub(BACKDROP_RING_TRIM_PX);
    let ty0 = by.saturating_sub(BACKDROP_RING_TRIM_PX);
    let tx1 = bx.saturating_add(bw).saturating_add(BACKDROP_RING_TRIM_PX).min(frame_w);
    let ty1 = by.saturating_add(bh).saturating_add(BACKDROP_RING_TRIM_PX).min(frame_h);

    let mut samples = Vec::new();
    let mut rs = Vec::new();
    let mut gs = Vec::new();
    let mut bs = Vec::new();
    for y in oy0..oy1 {
        let row_off = (y as usize) * stride_bytes;
        for x in ox0..ox1 {
            if x >= tx0 && x < tx1 && y >= ty0 && y < ty1 {
                continue;
            }
            let off = row_off + (x as usize) * 4;
            let b = bgra[off];
            let g = bgra[off + 1];
            let r = bgra[off + 2];
            samples.push(RingSample {
                x: x as f64 - bx as f64,
                y: y as f64 - by as f64,
                rgb: [r, g, b],
            });
            rs.push(r);
            gs.push(g);
            bs.push(b);
        }
    }

    if samples.len() < 8 {
        return Some(CleanBackdropResult {
            method: BackdropMethod::GhostSlotFallback,
            width: bw,
            height: bh,
            patch_bgra: Vec::new(),
            rmse_255: 0.0,
            inlier_rate: 0.0,
            period_px: None,
            autocorr_peak: 0.0,
            elapsed_us: start.elapsed().as_micros() as u64,
        });
    }

    // 2. Solid flat color check via IQR.
    let max_iqr = channel_iqr(rs.clone())
        .max(channel_iqr(gs.clone()))
        .max(channel_iqr(bs.clone()));
    if max_iqr <= BACKDROP_FLAT_IQR_THRESHOLD {
        let mr = channel_median(rs);
        let mg = channel_median(gs);
        let mb = channel_median(bs);
        let mut patch = vec![0u8; (bw as usize) * (bh as usize) * 4];
        for px in patch.chunks_exact_mut(4) {
            px[0] = mb;
            px[1] = mg;
            px[2] = mr;
            px[3] = 255;
        }
        return Some(CleanBackdropResult {
            method: BackdropMethod::SolidMedian,
            width: bw,
            height: bh,
            patch_bgra: patch,
            rmse_255: 0.0,
            inlier_rate: 1.0,
            period_px: None,
            autocorr_peak: 0.0,
            elapsed_us: start.elapsed().as_micros() as u64,
        });
    }

    // 3. Least-squares RGB plane fit (`RMSE < 6/255` and inlier `> 80%`).
    if let (Some(pr), Some(pg), Some(pb)) = (
        fit_channel_plane(&samples, 0),
        fit_channel_plane(&samples, 1),
        fit_channel_plane(&samples, 2),
    ) {
        let mut sq_err = 0.0f64;
        let mut inliers = 0usize;
        for s in &samples {
            let er = pr[0] * s.x + pr[1] * s.y + pr[2] - f64::from(s.rgb[0]);
            let eg = pg[0] * s.x + pg[1] * s.y + pg[2] - f64::from(s.rgb[1]);
            let eb = pb[0] * s.x + pb[1] * s.y + pb[2] - f64::from(s.rgb[2]);
            sq_err += (er * er + eg * eg + eb * eb) / 3.0;
            if er.abs().max(eg.abs()).max(eb.abs()) <= f64::from(BACKDROP_PLANE_RMSE_MAX_255) {
                inliers += 1;
            }
        }
        let rmse = (sq_err / samples.len() as f64).sqrt() as f32;
        let inlier_rate = inliers as f32 / samples.len() as f32;
        if rmse < BACKDROP_PLANE_RMSE_MAX_255 && inlier_rate > BACKDROP_PLANE_INLIER_MIN {
            let mut patch = vec![0u8; (bw as usize) * (bh as usize) * 4];
            for y in 0..bh {
                for x in 0..bw {
                    let fx = x as f64;
                    let fy = y as f64;
                    let r = (pr[0] * fx + pr[1] * fy + pr[2]).round().clamp(0.0, 255.0) as u8;
                    let g = (pg[0] * fx + pg[1] * fy + pg[2]).round().clamp(0.0, 255.0) as u8;
                    let b = (pb[0] * fx + pb[1] * fy + pb[2]).round().clamp(0.0, 255.0) as u8;
                    let off = ((y as usize) * (bw as usize) + (x as usize)) * 4;
                    patch[off] = b;
                    patch[off + 1] = g;
                    patch[off + 2] = r;
                    patch[off + 3] = 255;
                }
            }
            return Some(CleanBackdropResult {
                method: BackdropMethod::LinearPlane,
                width: bw,
                height: bh,
                patch_bgra: patch,
                rmse_255: rmse,
                inlier_rate,
                period_px: None,
                autocorr_peak: 0.0,
                elapsed_us: start.elapsed().as_micros() as u64,
            });
        }
    }

    // 4. Periodic texture synthesis (ONLY when T0 classified tile as `texture`).
    if is_texture_tile && start.elapsed().as_millis() as u64 <= BACKDROP_TEXTURE_BUDGET_MS {
        let roi @ (rx, ry, rw, rh) = compute_texture_roi(frame_w, frame_h, bbox);
        let tw = rw as usize;
        let th = rh as usize;
        let mut gray = vec![0.0f32; tw * th];
        for y in 0..th {
            let row = (ry as usize + y) * stride_bytes;
            for x in 0..tw {
                let off = row + (rx as usize + x) * 4;
                gray[y * tw + x] = 0.114 * f32::from(bgra[off])
                    + 0.587 * f32::from(bgra[off + 1])
                    + 0.299 * f32::from(bgra[off + 2]);
            }
        }
        let maybe_x = best_1d_period(&gray, tw, th, true, start, BACKDROP_TEXTURE_BUDGET_MS);
        let maybe_y = maybe_x.and_then(|_| {
            best_1d_period(&gray, tw, th, false, start, BACKDROP_TEXTURE_BUDGET_MS)
        });
        if let (Some((px, sx)), Some((py, sy))) = (maybe_x, maybe_y) {
            let peak = sx.max(sy);
            if peak >= BACKDROP_TEXTURE_AUTOCORR_MIN
                && px > 0
                && py > 0
                && (start.elapsed().as_millis() as u64) <= BACKDROP_TEXTURE_BUDGET_MS
            {
                let (tile_x, tile_y) = choose_texture_tile_origin(roi, bbox, px, py);
                let mut patch = vec![0u8; (bw as usize) * (bh as usize) * 4];
                let feather = BACKDROP_TEXTURE_FEATHER_PX;
                for y in 0..bh {
                    for x in 0..bw {
                        // Phase-aligned tile lookup from the valid surrounding region near bbox.
                        let dx = (bx as i64 + x as i64 - tile_x as i64).rem_euclid(px as i64) as u32;
                        let dy = (by as i64 + y as i64 - tile_y as i64).rem_euclid(py as i64) as u32;
                        let src_x = tile_x.saturating_add(dx).min(frame_w - 1);
                        let src_y = tile_y.saturating_add(dy).min(frame_h - 1);
                    let src_off = (src_y as usize) * stride_bytes + (src_x as usize) * 4;
                    let dst_off = ((y as usize) * (bw as usize) + (x as usize)) * 4;
                    // Linear 4px edge alpha feathering.
                    let edge_dist = x.min(y).min(bw - 1 - x).min(bh - 1 - y);
                    let alpha = if edge_dist < feather {
                        ((edge_dist + 1) as f32 / (feather + 1) as f32 * 255.0).round() as u8
                    } else {
                        255
                    };
                    patch[dst_off] = bgra[src_off];
                    patch[dst_off + 1] = bgra[src_off + 1];
                    patch[dst_off + 2] = bgra[src_off + 2];
                    patch[dst_off + 3] = alpha;
                }
            }
            return Some(CleanBackdropResult {
                method: BackdropMethod::PeriodicTexture,
                width: bw,
                height: bh,
                patch_bgra: patch,
                rmse_255: 0.0,
                inlier_rate: 1.0,
                period_px: Some((px, py)),
                autocorr_peak: peak,
                    elapsed_us: start.elapsed().as_micros() as u64,
                });
            }
        }
    }

    // 5. Explicit v1 fallback (frosted/dimmed dashed ghost slot; no LaMa).
    Some(CleanBackdropResult {
        method: BackdropMethod::GhostSlotFallback,
        width: bw,
        height: bh,
        patch_bgra: Vec::new(),
        rmse_255: 0.0,
        inlier_rate: 0.0,
        period_px: None,
        autocorr_peak: 0.0,
        elapsed_us: start.elapsed().as_micros() as u64,
    })
}
