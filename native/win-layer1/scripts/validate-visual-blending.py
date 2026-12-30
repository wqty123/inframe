"""Pixel-level validation that overlay ink blends into the desktop.

Visual gate (issue #120/#122): frameless ink leaves the backdrop transparent and the
rendered glyphs keep WCAG >= 4.5:1 contrast against the real desktop underneath. The
old gate required an opaque callout surface box; that forced the retired solid card
and is deliberately gone. The callout is painted with textRgb only (no backgroundRgb),
and the gate verifies (a) the backdrop inside the callout stays transparent, (b) glyph
pixels are actually drawn, and (c) their measured relative-luminance contrast against
the pre-paint backdrop is >= 4.5:1.

Run the daemon with INFRAME_OVERLAY_CAPTURE_VISIBLE=1 for this diagnostic. Production
startup omits that variable and still uses WDA_EXCLUDEFROMCAPTURE.
"""
import ctypes, json, os, sys, time
_sys_dir = os.path.dirname(os.path.abspath(__file__))
if _sys_dir not in sys.path:
    sys.path.insert(0, _sys_dir)
from pipe_client import PipeClient, install_json_excepthook
install_json_excepthook('validate-visual-blending.py')
from PIL import ImageGrab

try:
    ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    pass

# Fixed physical-pixel probe area. These patches are transient and removed in finally.
X, Y = 320, 300
CALLOUT = {'x': X, 'y': Y, 'width': 170, 'height': 82}
GLINT = {'x': X, 'y': Y + 130, 'width': 170, 'height': 82}
BBOX = (X - 110, Y - 40, X + 220, Y + 640)
CALLOUT_INNER = (X + 8, Y + 8, X + 162, Y + 74)
WCAG_MIN_CONTRAST = 4.5


def rel_lum(rgb):
    """WCAG relative luminance (sRGB linearised)."""
    def channel(value):
        c = max(0.0, min(255.0, float(value))) / 255.0
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    r, g, b = (channel(v) for v in rgb[:3])
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def wcag_contrast(a, b):
    la, lb = rel_lum(a), rel_lum(b)
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)


def px(img, x, y):
    return img.getpixel((x - BBOX[0], y - BBOX[1]))[:3]


def delta(a, b):
    return max(abs(int(a[i]) - int(b[i])) for i in range(3))


def region_mean(img, box):
    """Mean RGB over a screen-space region (robust against single-pixel noise)."""
    rel = (box[0] - BBOX[0], box[1] - BBOX[1], box[2] - BBOX[0], box[3] - BBOX[1])
    raw = img.crop(rel).convert('RGB').tobytes()
    n = max(1, len(raw) // 3)
    return tuple(round(sum(raw[i + c] for i in range(0, len(raw), 3)) / n, 2) for c in range(3))


def diff_stats(before, after, box, threshold):
    changed = 0
    total = 0
    for yy in range(box[1], box[3]):
        for xx in range(box[0], box[2]):
            total += 1
            if delta(px(before, xx, yy), px(after, xx, yy)) >= threshold:
                changed += 1
    return changed, total


def glyph_contrast_stats(before, after, box, core_delta=96):
    """WCAG contrast between final glyph pixels and the unchanged backdrop beneath."""
    contrasts = []
    for yy in range(box[1], box[3]):
        for xx in range(box[0], box[2]):
            backdrop = px(before, xx, yy)
            glyph = px(after, xx, yy)
            if delta(backdrop, glyph) >= core_delta:
                contrasts.append(wcag_contrast(backdrop, glyph))
    contrasts.sort()
    if not contrasts:
        return {'count': 0, 'min': None, 'median': None, 'p25': None, 'max': None, 'fractionAtLeast4_5': 0.0}
    def quantile(q):
        return contrasts[min(len(contrasts) - 1, max(0, int(round((len(contrasts) - 1) * q))))]
    return {
        'count': len(contrasts),
        'min': round(contrasts[0], 2),
        'p25': round(quantile(0.25), 2),
        'median': round(quantile(0.5), 2),
        'max': round(contrasts[-1], 2),
        'fractionAtLeast4_5': round(sum(1 for c in contrasts if c >= WCAG_MIN_CONTRAST) / len(contrasts), 3),
    }


def count_near(img, rgb, box, tolerance=35):
    found = 0
    for yy in range(box[1], box[3]):
        for xx in range(box[0], box[2]):
            if delta(px(img, xx, yy), rgb) <= tolerance:
                found += 1
    return found


def main() -> int:
    result = {'pass': False}
    with PipeClient() as pipe:
        try:
            pipe.rpc('layer1.paint', {'op': 'clear_all'})
            time.sleep(0.12)
            before = ImageGrab.grab(BBOX, all_screens=True)
            # Pick the ink color from the real backdrop, mirroring the adaptive ink
            # contract: black or white whichever gives the larger WCAG ratio.
            backdrop_mean = region_mean(before, CALLOUT_INNER)
            dark_text, light_text = (18, 18, 22), (246, 246, 242)
            text_rgb = list(dark_text if wcag_contrast(backdrop_mean, dark_text) >= wcag_contrast(backdrop_mean, light_text) else light_text)
            style_contrast = wcag_contrast(backdrop_mean, text_rgb)
            pipe.rpc('layer1.paint', {
                'op': 'upsert', 'id': 'visual-blend-callout', 'kind': 'callout', 'content': 'blend test',
                'rect': CALLOUT, 'ttlMs': 5000,
                'style': {'textRgb': text_rgb, 'accentRgb': [70, 120, 180]},
            })
            pipe.rpc('layer1.paint', {
                'op': 'upsert', 'id': 'visual-blend-glint', 'kind': 'glint', 'content': '',
                'rect': GLINT, 'ttlMs': 5000,
                'style': {'accentRgb': [255, 235, 80]},
            })
            leader_rect = {'x': X, 'y': Y + 260, 'width': 170, 'height': 44}
            leader_target = (X - 70, Y + 230)
            pipe.rpc('layer1.paint', {
                'op': 'upsert', 'id': 'visual-blend-leader', 'kind': 'callout', 'content': 'leader test',
                'rect': leader_rect, 'ttlMs': 5000,
                'leaderTo': {'x': leader_target[0], 'y': leader_target[1]},
                'style': {'textRgb': text_rgb, 'accentRgb': [220, 20, 20]},
            })
            time.sleep(0.2)
            after = ImageGrab.grab(BBOX, all_screens=True)
            leader_hits = count_near(after, (220, 20, 20), (X - 80, Y + 220, X + 180, Y + 590))
            glyph_changed, inner_total = diff_stats(before, after, CALLOUT_INNER, 24)
            weak_changed, _ = diff_stats(before, after, CALLOUT_INNER, 8)
            contrast = glyph_contrast_stats(before, after, CALLOUT_INNER)
            transparent_ratio = round(1.0 - weak_changed / max(1, inner_total), 3)
            checks = {
                'outside_patch_unchanged': delta(region_mean(before, (X - 30, Y - 30, X - 20, Y - 20)), region_mean(after, (X - 30, Y - 30, X - 20, Y - 20))) <= 3,
                'thin_leader_line_visible_outside_callout': leader_hits >= 3,
                'callout_glyphs_visible': glyph_changed >= 25,
                'callout_background_transparent': transparent_ratio >= 0.60,
                'callout_corner_transparent': delta(region_mean(before, (X, Y, X + 5, Y + 5)), region_mean(after, (X, Y, X + 5, Y + 5))) <= 3,
                'callout_text_contrast_wcag_4_5': contrast['count'] >= 10 and contrast['median'] is not None and contrast['median'] >= WCAG_MIN_CONTRAST and contrast['fractionAtLeast4_5'] >= 0.80,
                'callout_style_contrast_with_backdrop_4_5': style_contrast >= WCAG_MIN_CONTRAST,
                'glint_border_visible': delta(region_mean(before, (X + 4, GLINT['y'] - 1, X + 7, GLINT['y'] + 2)), region_mean(after, (X + 4, GLINT['y'] - 1, X + 7, GLINT['y'] + 2))) >= 8,
                'glint_interior_transparent': delta(region_mean(before, (X + 80, GLINT['y'] + 36, X + 90, GLINT['y'] + 46)), region_mean(after, (X + 80, GLINT['y'] + 36, X + 90, GLINT['y'] + 46))) <= 3,
            }
            samples = {
                'outside': [region_mean(before, (X - 30, Y - 30, X - 20, Y - 20)), region_mean(after, (X - 30, Y - 30, X - 20, Y - 20))],
                'callout_backdropMean': [backdrop_mean, region_mean(after, CALLOUT_INNER)],
                'callout_corner': [region_mean(before, (X, Y, X + 5, Y + 5)), region_mean(after, (X, Y, X + 5, Y + 5))],
                'glint_border': [region_mean(before, (X + 4, GLINT['y'] - 1, X + 7, GLINT['y'] + 2)), region_mean(after, (X + 4, GLINT['y'] - 1, X + 7, GLINT['y'] + 2))],
                'glint_center': [region_mean(before, (X + 80, GLINT['y'] + 36, X + 90, GLINT['y'] + 46)), region_mean(after, (X + 80, GLINT['y'] + 36, X + 90, GLINT['y'] + 46))],
            }
            result = {
                'pass': all(checks.values()), 'checks': checks, 'samples': samples,
                'leaderHits': leader_hits,
                'glyphPixels': glyph_changed, 'transparentRatio': transparent_ratio,
                'textRgb': text_rgb, 'styleContrast': round(style_contrast, 2),
                'glyphContrast': contrast, 'wcagMinContrast': WCAG_MIN_CONTRAST,
            }
        finally:
            try:
                pipe.rpc('layer1.paint', {'op': 'clear_all'})
            except Exception:
                pass
    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0 if result.get('pass') else 1


if __name__ == '__main__':
    raise SystemExit(main())
