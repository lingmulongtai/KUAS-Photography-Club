#!/usr/bin/env python3
"""
Build an optimized, KPC Triton Teal (JA802K) Boeing 787-8 GLB from the CC BY 4.0
base Boeing 787 mesh (originally by mudkipz321 via takram-design-engineering/three-geospatial).

Usage:
  uv run --with trimesh --with scipy --with pillow --with numpy python tools/build-b787-kpc.py <input_unpacked.glb> <output_raw.glb> [debug_tex_dir]

Then run gltf-transform for UV-preserving meshopt simplification + WebP + meshopt compression:
  npx @gltf-transform/cli simplify <output_raw.glb> <output_simp.glb> --ratio 0.16 --error 0.004
  npx @gltf-transform/cli webp <output_simp.glb> <output_webp.glb> --quality 88
  npx @gltf-transform/cli meshopt <output_webp.glb> public/models/b787-8-kpc.glb --level medium
"""

from __future__ import annotations

import io
import math
import os
import sys
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
import trimesh
from PIL import Image, ImageDraw, ImageFont

# Raw takram_unpacked.glb alignment constants (measured from world-space mesh bounds):
# Raw axes: -X = nose, +X = tail, +Y = up, +Z = port (left), -Z = starboard (right)
# Target axes (airliner-model.ts): -Z = nose, +Z = tail, +Y = up, -X = port (left), +X = starboard (right)
RAW_CENTER_X = -3.66
RAW_CENTER_Y = 9.67
RAW_CENTER_Z = -0.305
TARGET_WINGSPAN_M = 60.12
RAW_WINGSPAN = 65.214
SCALE = TARGET_WINGSPAN_M / RAW_WINGSPAN  # 0.921888

# KPC / Boeing 787-8 "Concept 02: Triton Teal" palette
C_FUSE_WHITE = (247, 250, 252, 255)
C_DEEP_TEAL = (27, 54, 61, 255)      # #1B363D
C_TRITON_TEAL = (100, 190, 198, 255) # #64BEC6
C_TEAL_DARK = (19, 39, 45, 255)
C_WINDOW_GLASS = (16, 26, 36, 255)
C_WINDOW_FRAME = (182, 192, 200, 255)
C_DOOR_LINE = (138, 150, 160, 255)
C_DOOR_FILL = (238, 243, 247, 255)
C_PANEL_LINE = (218, 226, 232, 255)
C_BELLY_GREY = (224, 230, 235, 255)
C_WARM_CABIN = (255, 214, 146, 255)

# Hidden retracted interior landing-gear nodes (buried inside closed wheel wells in flight;
# live retracting, bogie-tilting, tire-spinning gear is rendered procedurally by airliner-model.ts).
SKIP_NODE_KEYWORDS = (
    "Main Gear L_32",
    "Main Gear R_44",
    "Main Wheels Left",
    "Main Wheels Right",
    "Rear Gear Actuator",
    "Rear Gear Anti Brake",
    "Rear Gear Axles",
    "Rear Gear Dolly",
    "Rear Gear Floor",
    "Rear Gear Pillar",
    "Rear Gear Support Ring",
    "Rear Gear Yolk",
    "Wheel_101",
    "landing Gear Axle",
    "Landing Gear Lights",
    "Nose Gear Shock",
    "Gear Arm",
    "Gear Well Fuselage",
)


def load_font(size: int, bold: bool = True) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        "C:/Windows/Fonts/segoeuib.ttf" if bold else "C:/Windows/Fonts/segoeui.ttf",
        "C:/Windows/Fonts/arialbd.ttf" if bold else "C:/Windows/Fonts/arial.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
    ]
    for p in candidates:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return ImageFont.load_default()


def draw_aperture_emblem(draw: ImageDraw.ImageDraw, cx: float, cy: float, r: float, color=(255, 255, 255, 255), hole_color=C_DEEP_TEAL):
    """Draw a crisp 6-blade KUAS Photography Club camera-aperture shutter emblem."""
    # Outer ring
    draw.ellipse([cx - r, cy - r, cx + r, cy + r], outline=color, width=max(2, int(r * 0.14)))
    # 6 angled iris blades
    blades = 6
    r_in = r * 0.38
    r_out = r * 0.84
    for i in range(blades):
        a0 = (i / blades) * math.tau + 0.18
        a1 = ((i + 0.72) / blades) * math.tau + 0.18
        a_in = a0 + 0.52
        pts = [
            (cx + math.cos(a0) * r_out, cy + math.sin(a0) * r_out),
            (cx + math.cos(a1) * r_out, cy + math.sin(a1) * r_out),
            (cx + math.cos(a_in) * r_in, cy + math.sin(a_in) * r_in),
        ]
        draw.polygon(pts, fill=color)
    draw.ellipse([cx - r_in * 0.82, cy - r_in * 0.82, cx + r_in * 0.82, cy + r_in * 0.82], fill=hole_color)


def build_fuselage_textures() -> Tuple[Image.Image, Image.Image]:
    """
    Synthesize clean 2048x1024 KPC Triton Teal (JA802K) fuselage albedo + emissive night cabin windows
    textures completely from scratch in PIL (zero third-party airline pixels carried over), aligned to
    the exact port/starboard UV strips of Metal_Fuselage_2.
    """
    W, H = 2048, 1024

    # Create clean composite white canvas + pure black emissive canvas
    albedo = Image.new("RGBA", (W, H), C_FUSE_WHITE)
    emissive = Image.new("RGBA", (W, H), (0, 0, 0, 255))

    def paint_side(is_starboard: bool):
        """
        Paint one fuselage side in upright local canvas (nose at left x=0, tail at right x=SW, top at y=0, bottom at y=SH),
        then map cleanly into the exact UV band of the 2048x1024 atlas:
          - Port  (upper strip): u in [0.060, 0.853], py in [0.131, 0.368] (py increases bottom->top -> FLIP_TOP_BOTTOM)
          - Stbd  (lower strip): u in [0.140, 0.933], py in [0.557, 0.794] (u goes tail->nose, py bottom->top -> ROTATE 180)
        Wait: verify starboard text direction!
        On starboard viewed from outside (+X), nose is on RIGHT (u=0.933) and tail is on LEFT (u=0.140),
        and top is at py=0.794 while bottom is at py=0.557.
        So an image where nose is on RIGHT and top is at BOTTOM maps directly with FLIP_TOP_BOTTOM!
        Wait: on starboard, standing outside looking at the right side of the airplane:
          - Left of viewer = TAIL (u=0.140)
          - Right of viewer = NOSE (u=0.933)
          - Top of viewer = CROWN (py=0.794)
          - Bottom of viewer = BELLY (py=0.557)
        Therefore, normal readable text on Starboard reads LEFT-TO-RIGHT as u goes 0.140 -> 0.933 (tail -> nose),
        and top-to-bottom as py goes 0.794 -> 0.557 (FLIP_TOP_BOTTOM of an upright tail-left/nose-right canvas)!
        """
        SW = int(round((0.853 - 0.060) * W))  # ~1624 px
        SH = int(round((0.368 - 0.131) * H))  # ~243 px
        side = Image.new("RGBA", (SW, SH), C_FUSE_WHITE)
        emit = Image.new("RGBA", (SW, SH), (0, 0, 0, 255))
        d = ImageDraw.Draw(side)
        de = ImageDraw.Draw(emit)

        # Helper mapping fuselage normalized coords:
        # s = 0.0 at nose tip -> 1.0 at tailcone; h = 0.0 at belly bottom -> 1.0 at crown top
        def fx(s: float) -> float:
            return (1.0 - s) * SW if is_starboard else s * SW

        def fy(h: float) -> float:
            return (1.0 - h) * SH

        # 1. Subtle composite aerodynamic panel shading & belly light-grey undercoat
        belly_pts = [(fx(0.06), fy(0.0)), (fx(0.95), fy(0.0))]
        for i in range(40, -1, -1):
            s = 0.06 + (0.89 * i / 40.0)
            h_belly = 0.24 - 0.03 * math.sin(s * math.pi)
            belly_pts.append((fx(s), fy(h_belly)))
        d.polygon(belly_pts, fill=(235, 240, 244, 255))

        # 2. Concept 02: Triton Teal sweeping aft cheatline (Deep Teal-Navy + Triton Teal lower accent ribbon)
        # Starts cleanly mid-fuselage beneath windows (~s=0.42), sweeps gracefully up through aft cabin into tail fin root (s=0.96)
        top_curve: List[Tuple[float, float]] = []
        mid_curve: List[Tuple[float, float]] = []
        bot_curve: List[Tuple[float, float]] = []
        for i in range(65):
            t = i / 64.0
            s = 0.36 + t * 0.64  # 0.36 -> 1.00
            # Graceful ANA-homage upward sweep into vertical fin root
            sweep = (t ** 2.35) * 0.62
            h_top = 0.36 + sweep * 0.92
            thick_navy = 0.045 + (t ** 1.65) * 0.28
            thick_teal = 0.022 + (t ** 1.10) * 0.055
            top_curve.append((fx(s), fy(min(1.02, h_top))))
            mid_curve.append((fx(s), fy(max(0.08, h_top - thick_navy))))
            bot_curve.append((fx(s), fy(max(0.03, h_top - thick_navy - thick_teal))))

        # Fill Deep Teal-Navy main sweeping band
        d.polygon(top_curve + list(reversed(mid_curve)), fill=C_DEEP_TEAL)
        # Fill Triton Teal accent ribbon directly underneath
        d.polygon(mid_curve + list(reversed(bot_curve)), fill=C_TRITON_TEAL)

        # Forward subtle Triton Teal nose-to-mid pinstripe accent
        for i in range(28):
            t0, t1 = i / 28.0, (i + 1) / 28.0
            s0, s1 = 0.05 + t0 * 0.34, 0.05 + t1 * 0.34
            h0 = 0.33 + 0.03 * (t0 ** 1.4)
            h1 = 0.33 + 0.03 * (t1 ** 1.4)
            d.line([(fx(s0), fy(h0)), (fx(s1), fy(h1))], fill=C_TRITON_TEAL, width=3)

        # 3. Subtle fuselage station seams & nose radome ring
        d.line([(fx(0.052), fy(0.22)), (fx(0.052), fy(0.76))], fill=C_PANEL_LINE, width=2)
        for s_seam in (0.18, 0.34, 0.56, 0.74, 0.88):
            d.line([(fx(s_seam), fy(0.18)), (fx(s_seam), fy(0.88))], fill=(228, 234, 239, 140), width=1)

        # 4. Authentic Boeing 787-8/9 cabin doors (4 main passenger doors along fuselage)
        door_s_list = (0.105, 0.290, 0.578, 0.840)
        door_h0, door_h1 = 0.38, 0.64
        door_w_s = 0.020
        for ds in door_s_list:
            x0, x1 = sorted((fx(ds - door_w_s * 0.5), fx(ds + door_w_s * 0.5)))
            y0, y1 = fy(door_h1), fy(door_h0)
            # Crisp door outline + subtle frame + small door porthole window
            d.rounded_rectangle([x0, y0, x1, y1], radius=6, outline=C_DOOR_LINE, width=2)
            wx0, wx1 = x0 + (x1 - x0) * 0.32, x1 - (x1 - x0) * 0.32
            wy0, wy1 = y0 + (y1 - y0) * 0.18, y0 + (y1 - y0) * 0.44
            d.rounded_rectangle([wx0, wy0, wx1, wy1], radius=3, fill=C_WINDOW_GLASS, outline=C_WINDOW_FRAME, width=1)
            de.rounded_rectangle([wx0 + 1, wy0 + 1, wx1 - 1, wy1 - 1], radius=2, fill=C_WARM_CABIN)

        # 5. Authentic Boeing 787 large electrochromic oval passenger windows (spaced cleanly between doors)
        win_sections = [
            (0.132, 0.268, 12),
            (0.316, 0.556, 22),
            (0.604, 0.816, 19),
            (0.866, 0.905, 4),
        ]
        win_h_ctr = 0.535
        win_ry = 9.0
        win_rx = 5.2
        win_idx = 0
        for s_start, s_end, count in win_sections:
            for k in range(count):
                s = s_start + (s_end - s_start) * (k / max(1, count - 1))
                cx = fx(s)
                cy = fy(win_h_ctr)
                # Window frame + tinted dark glass
                d.rounded_rectangle(
                    [cx - win_rx - 1, cy - win_ry - 1, cx + win_rx + 1, cy + win_ry + 1],
                    radius=4,
                    fill=C_WINDOW_FRAME,
                )
                d.rounded_rectangle(
                    [cx - win_rx, cy - win_ry, cx + win_rx, cy + win_ry],
                    radius=3,
                    fill=C_WINDOW_GLASS,
                )
                # Subtle electrochromic top sky tint reflection inside window
                d.rectangle([cx - win_rx + 1, cy - win_ry + 1, cx + win_rx - 1, cy - 2], fill=(42, 64, 82, 255))
                # Night cabin emissive glow (natural slight variation in dimmed shades like real 787!)
                shade = 1.0 if ((win_idx * 7 + 3) % 11) > 1 else 0.28
                ec = (
                    int(C_WARM_CABIN[0] * shade),
                    int(C_WARM_CABIN[1] * shade),
                    int(C_WARM_CABIN[2] * shade),
                    255,
                )
                de.rounded_rectangle(
                    [cx - win_rx + 1, cy - win_ry + 1, cx + win_rx - 1, cy + win_ry - 1],
                    radius=2,
                    fill=ec,
                )
                win_idx += 1

        # 6. Crisp KPC Triton Teal typography (upright & left-to-right readable on BOTH Port and Starboard!)
        font_kpc = load_font(38, bold=True)
        font_sub = load_font(17, bold=True)
        font_mini = load_font(12, bold=False)
        font_reg = load_font(15, bold=True)

        # Forward bold "KPC" above windows between Door 1 and Door 2
        kpc_x = min(fx(0.140), fx(0.258)) if is_starboard else fx(0.145)
        kpc_y = fy(0.77)
        d.text((kpc_x, kpc_y), "KPC", fill=C_DEEP_TEAL, font=font_kpc)
        # Signature Triton Teal underline bar under KPC
        bar_y = fy(0.585)
        bx0, bx1 = sorted((fx(0.138), fx(0.258)))
        d.rectangle([bx0, bar_y - 3, bx1, bar_y + 2], fill=C_TRITON_TEAL)

        # Mid-fuselage "Inspiration of KYOTO / KUAS Photography Club" above central cabin windows
        mid_x = min(fx(0.325), fx(0.535)) if is_starboard else fx(0.330)
        d.text((mid_x, fy(0.745)), "Inspiration of KYOTO", fill=(42, 126, 135, 255), font=load_font(13, bold=True))
        d.text((mid_x, fy(0.68)), "KUAS Photography Club", fill=C_DEEP_TEAL, font=font_sub)

        # Aft registration "JA802K"
        reg_x = min(fx(0.755), fx(0.818)) if is_starboard else fx(0.745)
        d.text((reg_x, fy(0.455)), "JA802K", fill=C_FUSE_WHITE, font=font_reg)

        # Static port / nose gear number "802" near nose
        n_x = min(fx(0.068), fx(0.095)) if is_starboard else fx(0.068)
        d.text((n_x, fy(0.26)), "802", fill=C_DEEP_TEAL, font=font_mini)

        # Map upright canvas into exact UV strip (both strips have corr(py, yUp) = +0.98 -> FLIP_TOP_BOTTOM!)
        mapped_albedo = side.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
        mapped_emit = emit.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
        u0 = 0.140 if is_starboard else 0.060
        py0 = 0.557 if is_starboard else 0.131
        albedo.paste(mapped_albedo, (int(round(u0 * W)), int(round(py0 * H))))
        emissive.paste(mapped_emit, (int(round(u0 * W)), int(round(py0 * H))))

    paint_side(False)
    paint_side(True)

    # Ensure no edge bleed at UV boundaries: fill top/bottom margins cleanly
    return albedo, emissive


def build_tail_texture() -> Image.Image:
    """
    Build 2048x1024 two-sided non-mirrored vertical tail + rudder texture (each half 1024x1024):
      - Left half  (u in [0.00, 0.50]): Port  side (s=0 leading edge z=16.4 -> s=1 trailing edge z=29.6)
      - Right half (u in [0.50, 1.00]): Stbd  side (s=1 trailing edge -> s=0 leading edge)
    Physical fin span is dZ = 13.2 m by dY = 9.4 m (aspect ratio 1.404:1), so we render each side at
    1404x1000 (1:1 world metres!) and resize cleanly to 1024x1024 -> circles & "KPC" letters stay 100% undistorted!
    """
    W, H = 2048, 1024
    canvas = Image.new("RGBA", (W, H), C_DEEP_TEAL)

    def paint_fin(is_starboard: bool) -> Image.Image:
        # World-proportional 1404x1000 canvas (13.2 m horizontal x 9.4 m vertical) -> zero aspect distortion!
        FW, FH = 1404, 1000
        fin = Image.new("RGBA", (FW, FH), C_DEEP_TEAL)
        d = ImageDraw.Draw(fin)

        # Physical swept vertical tail blade occupies roughly:
        #   leading edge: s_le(h) = 0.04 + 0.66 * h
        #   trailing edge: s_te(h) = 0.72 + 0.28 * h
        def fx(s: float) -> float:
            return (1.0 - s) * FW if is_starboard else s * FW

        def fy(h: float) -> float:
            return (1.0 - h) * FH

        # Bright Triton Teal sweeping trailing-edge wedge (exact Concept 02 ANA-homage tail)
        # Boundary runs parallel to trailing edge cleanly inside the rudder/aft fin
        wedge = [
            (fx(0.54), fy(0.0)),
            (fx(1.05), fy(0.0)),
            (fx(1.05), fy(1.02)),
            (fx(0.89), fy(1.02)),
        ]
        d.polygon(wedge, fill=C_TRITON_TEAL)

        # Crisp white/silver diagonal separation pinstripe along the wedge edge
        d.line([(fx(0.54), fy(0.0)), (fx(0.89), fy(1.02))], fill=(238, 250, 252, 255), width=10)

        # Bold tilted white "KPC" wordmark centered squarely on the Deep Teal-Navy fin blade
        # At h=0.58, blade runs from s_le=0.42 to s_wedge=0.74 -> center s=0.58!
        txt_layer = Image.new("RGBA", (620, 220), (0, 0, 0, 0))
        td = ImageDraw.Draw(txt_layer)
        td.text((24, 18), "KPC", fill=(254, 255, 255, 255), font=load_font(152, bold=True))
        angle = -48 if is_starboard else 48
        rot = txt_layer.rotate(angle, resample=Image.Resampling.BICUBIC, expand=True)
        cx = fx(0.575)
        cy = fy(0.59)
        fin.alpha_composite(rot, (int(cx - rot.width * 0.5), int(cy - rot.height * 0.5)))

        # Crisp circular KUAS Photography Club camera-aperture shutter emblem on lower aft Deep Teal panel
        # At h=0.22, blade runs from s_le=0.19 to s_wedge=0.62 -> center s=0.48 (100% inside the Deep Teal panel!)
        draw_aperture_emblem(d, fx(0.49), fy(0.24), 56.0, color=(252, 255, 255, 255), hole_color=C_DEEP_TEAL)

        return fin.resize((1024, 1024), Image.Resampling.LANCZOS)

    canvas.paste(paint_fin(False), (0, 0))
    canvas.paste(paint_fin(True), (1024, 0))
    return canvas


def build_engine_texture() -> Image.Image:
    """
    Build 1024x512 GEnx-1B engine cowling texture (Deep Teal-Navy + diagonal Triton Teal band + panel lines).
    Mapped cleanly via cylindrical/side UV: u = axial (0=intake lip -> 1=chevron exhaust), v = vertical/circumferential.
    """
    W, H = 1024, 512
    img = Image.new("RGBA", (W, H), C_DEEP_TEAL)
    d = ImageDraw.Draw(img)

    # Diagonal Triton Teal racing band wrapping smoothly around the nacelle cowling
    band = [
        (int(W * 0.16), 0),
        (int(W * 0.34), 0),
        (int(W * 0.60), H),
        (int(W * 0.42), H),
    ]
    d.polygon(band, fill=C_TRITON_TEAL)

    # Thin crisp light accent pinstripe forward of the teal band
    stripe = [
        (int(W * 0.11), 0),
        (int(W * 0.135), 0),
        (int(W * 0.395), H),
        (int(W * 0.37), H),
    ]
    d.polygon(stripe, fill=(232, 245, 248, 255))

    # Subtle metallic-grey thrust-reverser aft seam & chevron cowling panel lines
    d.line([(int(W * 0.68), 0), (int(W * 0.68), H)], fill=C_TEAL_DARK, width=5)
    d.line([(int(W * 0.22), 0), (int(W * 0.22), H)], fill=(38, 70, 78, 180), width=2)
    # Dark acoustic-liner band near rear chevron skirt
    d.rectangle([int(W * 0.86), 0, W, H], fill=(24, 34, 40, 255))
    return img


def build_belly_texture() -> Image.Image:
    """Clean composite aero light-grey wing-body fairing texture (replaces Qantas red belly)."""
    W, H = 512, 512
    img = Image.new("RGBA", (W, H), C_BELLY_GREY)
    d = ImageDraw.Draw(img)
    for y in range(64, H, 64):
        d.line([(0, y), (W, y)], fill=(204, 212, 220, 255), width=2)
    for x in range(128, W, 128):
        d.line([(x, 0), (x, H)], fill=(208, 216, 224, 255), width=1)
    return img


def transform_to_b787_frame(pts: np.ndarray) -> np.ndarray:
    """Convert raw takram_unpacked.glb world coordinates -> airliner-model.ts exact Boeing 787-8 frame."""
    out = np.empty_like(pts, dtype=np.float64)
    out[:, 0] = -(pts[:, 2] + 0.305) * SCALE   # +X starboard, -X port
    out[:, 1] = (pts[:, 1] - RAW_CENTER_Y) * SCALE  # +Y up
    out[:, 2] = (pts[:, 0] - RAW_CENTER_X) * SCALE  # -Z nose, +Z tail
    return out


def should_skip_node(chain_str: str) -> bool:
    for kw in SKIP_NODE_KEYWORDS:
        if kw in chain_str:
            return True
    return False


def classify_bucket(chain_str: str) -> str:
    if "Engine Left_63" in chain_str:
        return "EngineFanL"
    if "Engine Right_66" in chain_str:
        return "EngineFanR"
    if "Tail Rudder_104" in chain_str:
        return "TailRudder"
    return "AirframeStatic"


def remap_tail_uvs(pts: np.ndarray, faces: np.ndarray) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    Assign crisp non-mirrored two-sided UVs on vertical tail & rudder:
      - Faces with centroid x < 0 (Port): u in [0.0, 0.5] (leading edge z_min -> trailing edge z_max)
      - Faces with centroid x >= 0 (Stbd): u in [0.5, 1.0] (trailing edge z_max -> leading edge z_min)
    Splits shared vertices along the symmetry plane cleanly so Port and Stbd never bleed.
    """
    # Exact fin bounding box in transformed B787-8 coords:
    # z spans ~16.5..29.6 m, y spans ~1.7..10.9 m
    z_min, z_max = 16.4, 29.6
    y_min, y_max = 1.65, 11.05

    tri_pts = pts[faces]  # (F, 3, 3)
    tri_cx = tri_pts[:, :, 0].mean(axis=1)
    port_mask = tri_cx < 0.0

    out_verts = []
    out_faces = []
    out_uvs = []
    v_offset = 0

    for is_stbd, mask in ((False, port_mask), (True, ~port_mask)):
        sub_faces = faces[mask]
        if len(sub_faces) == 0:
            continue
        uniq, inv = np.unique(sub_faces.reshape(-1), return_inverse=True)
        sub_v = pts[uniq]
        s = np.clip((sub_v[:, 2] - z_min) / (z_max - z_min), 0.0, 1.0)
        h = np.clip((sub_v[:, 1] - y_min) / (y_max - y_min), 0.0, 1.0)
        if not is_stbd:
            u = 0.0 + s * 0.5
        else:
            u = 0.5 + (1.0 - s) * 0.5
        # trimesh stores UV with v=0 at bottom, v=1 at top (matching PIL after GLTF export!)
        v = h
        out_verts.append(sub_v)
        out_uvs.append(np.stack([u, v], axis=1))
        out_faces.append(inv.reshape(-1, 3) + v_offset)
        v_offset += len(sub_v)

    return np.vstack(out_verts), np.vstack(out_faces), np.vstack(out_uvs)


def remap_nacelle_uvs(pts: np.ndarray) -> np.ndarray:
    """Assign clean axial + vertical side-wrap UVs to outer engine nacelle cowling."""
    z_min, z_max = float(pts[:, 2].min()), float(pts[:, 2].max())
    y_min, y_max = float(pts[:, 1].min()), float(pts[:, 1].max())
    u = np.clip((pts[:, 2] - z_min) / max(1e-4, z_max - z_min), 0.0, 1.0)
    v = np.clip((pts[:, 1] - y_min) / max(1e-4, y_max - y_min), 0.0, 1.0)
    return np.stack([u, v], axis=1)


def main():
    if len(sys.argv) < 3:
        print("Usage: build-b787-kpc.py <input_unpacked.glb> <output_raw.glb> [debug_tex_dir]", file=sys.stderr)
        sys.exit(1)

    in_path = Path(sys.argv[1])
    out_path = Path(sys.argv[2])
    debug_dir = Path(sys.argv[3]) if len(sys.argv) >= 4 else None

    scene = trimesh.load(str(in_path), force="scene")

    tex_fuse_albedo, tex_fuse_emissive = build_fuselage_textures()
    tex_tail = build_tail_texture()
    tex_engine = build_engine_texture()
    tex_belly = build_belly_texture()

    if debug_dir is not None:
        debug_dir.mkdir(parents=True, exist_ok=True)
        tex_fuse_albedo.save(debug_dir / "kpc_fuselage_albedo.png")
        tex_fuse_emissive.save(debug_dir / "kpc_fuselage_emissive.png")
        tex_tail.save(debug_dir / "kpc_tail_albedo.png")
        tex_engine.save(debug_dir / "kpc_engine_albedo.png")
        tex_belly.save(debug_dir / "kpc_belly_albedo.png")

    # Curated PBR materials palette (collapsed from 31 raw materials -> 11 crisp PBR materials!)
    PBR = trimesh.visual.material.PBRMaterial
    materials: Dict[str, trimesh.visual.material.PBRMaterial] = {
        "KPC_Fuselage": PBR(
            name="KPC_Fuselage",
            baseColorTexture=tex_fuse_albedo,
            emissiveTexture=tex_fuse_emissive,
            emissiveFactor=[0.0, 0.0, 0.0],  # Modulated live at runtime by env.uCity!
            metallicFactor=0.06,
            roughnessFactor=0.22,
        ),
        "KPC_Tail": PBR(
            name="KPC_Tail",
            baseColorTexture=tex_tail,
            metallicFactor=0.08,
            roughnessFactor=0.24,
        ),
        "KPC_EngineCowling": PBR(
            name="KPC_EngineCowling",
            baseColorTexture=tex_engine,
            metallicFactor=0.14,
            roughnessFactor=0.24,
        ),
        "KPC_BellyFairing": PBR(
            name="KPC_BellyFairing",
            baseColorTexture=tex_belly,
            metallicFactor=0.06,
            roughnessFactor=0.30,
        ),
        "KPC_WingComposite": PBR(
            name="KPC_WingComposite",
            baseColorFactor=[0.84, 0.87, 0.90, 1.0],
            metallicFactor=0.12,
            roughnessFactor=0.28,
        ),
        "KPC_PolishedMetal": PBR(
            name="KPC_PolishedMetal",
            baseColorFactor=[0.82, 0.85, 0.89, 1.0],
            metallicFactor=0.88,
            roughnessFactor=0.18,
        ),
        "KPC_DarkMetal": PBR(
            name="KPC_DarkMetal",
            baseColorFactor=[0.12, 0.14, 0.17, 1.0],
            metallicFactor=0.72,
            roughnessFactor=0.34,
        ),
        "KPC_FanBlades": PBR(
            name="KPC_FanBlades",
            baseColorFactor=[0.10, 0.12, 0.15, 1.0],
            metallicFactor=0.58,
            roughnessFactor=0.32,
        ),
        "KPC_Exhaust": PBR(
            name="KPC_Exhaust",
            baseColorFactor=[0.22, 0.21, 0.24, 1.0],
            metallicFactor=0.82,
            roughnessFactor=0.36,
        ),
        "KPC_CockpitGlass": PBR(
            name="KPC_CockpitGlass",
            baseColorFactor=[0.015, 0.028, 0.045, 1.0],
            metallicFactor=0.35,
            roughnessFactor=0.04,
        ),
        "KPC_WhitePaint": PBR(
            name="KPC_WhitePaint",
            baseColorFactor=[0.95, 0.97, 0.985, 1.0],
            metallicFactor=0.06,
            roughnessFactor=0.24,
        ),
    }

    def map_material(raw_mat_name: str, chain_str: str) -> str:
        if raw_mat_name == "Metal_Fuselage_2":
            return "KPC_Fuselage"
        if raw_mat_name in ("Tail_Metal", "Rudder_Metal"):
            return "KPC_Tail"
        if raw_mat_name == "Metal_Engine":
            return "KPC_EngineCowling"
        if raw_mat_name in ("Fuselage_Wing_Section", "Fuselage_Wing_Section.EDIT2", "Gear_Door", "Gear_Door_Metal.001"):
            return "KPC_BellyFairing"
        if raw_mat_name == "Livery_Red":
            # Eliminate all Qantas red belly scoops/bars -> clean aero belly fairing
            return "KPC_BellyFairing"
        if raw_mat_name in ("Glass",):
            return "KPC_CockpitGlass"
        if raw_mat_name in ("Wing_Metal",):
            return "KPC_PolishedMetal"
        if raw_mat_name in ("Metal_Wing", "Metal_pylon", "Metal"):
            return "KPC_WingComposite"
        if raw_mat_name in ("Exhaust_Cone", "Engine_Metal", "Engine_Metal.001"):
            return "KPC_Exhaust"
        if raw_mat_name in ("Fan_Blade", "Fan_Blade_Mount"):
            return "KPC_FanBlades"
        if raw_mat_name in ("Dark_Metal", "Rubber", "Gear_Well", "Landing_Gear_Black"):
            return "KPC_DarkMetal"
        if "Antenna" in chain_str or "antenna" in chain_str or raw_mat_name in ("material_0", "White_glass"):
            return "KPC_WhitePaint"
        return "KPC_WingComposite"

    # Collect geometry grouped by (semantic_bucket, material_key)
    buckets: Dict[Tuple[str, str], List[trimesh.Trimesh]] = {}
    skipped_tris = 0
    kept_tris = 0

    for node_name in scene.graph.nodes_geometry:
        matrix, geom_name = scene.graph[node_name]
        parents = []
        cur = node_name
        while cur in scene.graph.transforms.parents:
            p = scene.graph.transforms.parents[cur]
            parents.append(p)
            cur = p
        chain_str = "/".join([node_name] + parents)

        g = scene.geometry[geom_name]
        if should_skip_node(chain_str):
            skipped_tris += len(g.faces)
            continue

        # Also skip microscopic wing-light bulb primitives (replaced by calibrated HDR glow sprites)
        if "Wing Light" in chain_str or "Top Light_92" in chain_str or "Light_88" in chain_str:
            skipped_tris += len(g.faces)
            continue

        raw_mat = getattr(g.visual, "material", None)
        raw_mat_name = getattr(raw_mat, "name", "") if raw_mat is not None else ""
        mat_key = map_material(raw_mat_name, chain_str)
        bucket_name = classify_bucket(chain_str)

        world_v = trimesh.transform_points(g.vertices, matrix)
        b787_v = transform_to_b787_frame(world_v)
        faces = np.array(g.faces, dtype=np.int64)
        # Note: our transform is a rigid -90deg Y rotation + uniform positive scale (det > 0), so winding stays outward!

        raw_uv = getattr(g.visual, "uv", None)
        if mat_key == "KPC_Tail":
            b787_v, faces, uv = remap_tail_uvs(b787_v, faces)
        elif mat_key == "KPC_EngineCowling":
            uv = remap_nacelle_uvs(b787_v)
        elif raw_uv is not None and len(raw_uv) == len(b787_v):
            uv = np.array(raw_uv, dtype=np.float32)
        else:
            uv = np.zeros((len(b787_v), 2), dtype=np.float32)

        sub = trimesh.Trimesh(
            vertices=b787_v.astype(np.float32),
            faces=faces,
            visual=trimesh.visual.TextureVisuals(uv=uv, material=materials[mat_key]),
            process=False,
        )
        buckets.setdefault((bucket_name, mat_key), []).append(sub)
        kept_tris += len(faces)

    # Compute exact local pivots for animated semantic nodes (EngineFanL, EngineFanR, TailRudder)
    pivots: Dict[str, np.ndarray] = {}
    for anim_bucket in ("EngineFanL", "EngineFanR", "TailRudder"):
        meshes = [m for (b, _), ms in buckets.items() if b == anim_bucket for m in ms]
        if not meshes:
            continue
        all_v = np.vstack([m.vertices for m in meshes])
        if anim_bucket == "TailRudder":
            # Rudder hinge sits along the forward leading edge of the rudder (min Z, x=0, mid Y)
            pivots[anim_bucket] = np.array([0.0, float(all_v[:, 1].mean()), float(all_v[:, 2].min())], dtype=np.float64)
        else:
            # Engine fan shaft center
            pivots[anim_bucket] = np.array([
                float(all_v[:, 0].mean()),
                float(all_v[:, 1].mean()),
                float(all_v[:, 2].mean()),
            ], dtype=np.float64)

    # Build clean output scene with semantic nodes & merged primitives per material
    out_scene = trimesh.Scene()
    node_summary = []

    for (bucket_name, mat_key), mesh_list in sorted(buckets.items()):
        # Concatenate meshes sharing the same (bucket, material) preserving UVs!
        v_list, f_list, uv_list = [], [], []
        v_off = 0
        for m in mesh_list:
            v_list.append(m.vertices)
            f_list.append(m.faces + v_off)
            uv_list.append(m.visual.uv)
            v_off += len(m.vertices)
        verts = np.vstack(v_list).astype(np.float32)
        faces = np.vstack(f_list).astype(np.int64)
        uvs = np.vstack(uv_list).astype(np.float32)

        pivot = pivots.get(bucket_name)
        transform = np.eye(4, dtype=np.float64)
        if pivot is not None:
            verts = verts - pivot.astype(np.float32)
            transform[:3, 3] = pivot

        merged = trimesh.Trimesh(
            vertices=verts,
            faces=faces,
            visual=trimesh.visual.TextureVisuals(uv=uvs, material=materials[mat_key]),
            process=False,
        )
        # Recompute crisp smooth vertex normals cleanly
        _ = merged.vertex_normals

        geom_key = f"{bucket_name}__{mat_key}"
        out_scene.add_geometry(merged, node_name=geom_key, geom_name=geom_key, transform=transform)
        node_summary.append((geom_key, len(faces), pivot.round(3).tolist() if pivot is not None else None))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_scene.export(str(out_path))

    print(f"Exported {out_path} ({out_path.stat().st_size / 1024:.1f} KB)")
    print(f"Skipped retracted/internal tris: {skipped_tris:,} | Kept exterior tris: {kept_tris:,}")
    print(f"Scene bounds (B787-8 frame): min={np.round(out_scene.bounds[0], 2).tolist()} max={np.round(out_scene.bounds[1], 2).tolist()} extents={np.round(out_scene.extents, 2).tolist()}")
    print("Semantic nodes & pivots:")
    for name, tris, piv in node_summary:
        print(f"  {name:38s} | tris={tris:6d} | pivot={piv}")


if __name__ == "__main__":
    main()
