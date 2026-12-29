"""Build public/models/ai-airliner-a350.glb from CC BY 4.0 amvlab A350_nologo.glb.

Source asset:
  https://github.com/amvlab/aircraft-models (models/A350_nologo.glb, CC BY 4.0)

Modifications:
  1. Re-orients mesh from +X nose / +Z starboard to Three.js -Z forward / +Y up / +X starboard
     and normalizes wingspan to 58.0 m with fuselage/nacelle clearance at y >= 0.4 m.
  2. Lightens the dark-navy wing/stabilizer regions in the baked albedo texture to clean
     neutral commercial-airliner metallic light-grey wings + crisp off-white fuselage
     (midday bloom-safe albedo), preserving the A350 cockpit mask, passenger windows, doors,
     and turbofan spinner detail.
  3. Encodes passenger cabin window luminescence in texture alpha (alpha < 0.5 -> warm cabin
     window glow at night) and bakes a per-vertex COLOR_0 livery mask (tailfin, swept winglets,
     and engine outer cowlings -> alpha = 1.0) so a single InstancedMesh renders multiple
     unbranded airline liveries via instanceColor in 1 draw call.
  4. Compresses output via gltf-transform (512x512 WebP + meshopt + quantization).

Usage:
  uv run --with trimesh --with numpy --with scipy --with pillow python tools/build-ai-airliner.py <src_A350_nologo.glb>
"""
from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import numpy as np
from PIL import Image
import trimesh


TARGET_SPAN_M = 58.0
OUT_GLB = os.path.join(os.path.dirname(__file__), "..", "public", "models", "ai-airliner-a350.glb")


def remap_albedo_and_window_alpha(tex_img: Image.Image) -> Image.Image:
    """Repaint dark-navy wing/tail UV islands to clean neutral airliner silver-grey & encode cabin window alpha."""
    rgba = np.asarray(tex_img.convert("RGBA"), dtype=np.float32) / 255.0
    rgb = rgba[:, :, :3].copy()
    h, w, _ = rgb.shape
    ys, xs = np.mgrid[0:h, 0:w]
    u = xs / float(w)
    v = ys / float(h)

    # Identify dark-navy wing/tail/stabilizer paint regions (not cockpit mask, not engine fan blades, not tiny cabin windows)
    # In A350_nologo_tex.png:
    #   - Main wings + horizontal tail + vertical fin sit in lower-right & right-mid (v > 0.40, u > 0.30)
    #   - Cabin windows sit as small horizontal strips in left/top regions (v < 0.42 or u < 0.46)
    lum = 0.2126 * rgb[:, :, 0] + 0.7152 * rgb[:, :, 1] + 0.0722 * rgb[:, :, 2]
    blue_dom = (rgb[:, :, 2] - rgb[:, :, 0]) > 0.045

    # 1. Detect passenger cabin window ovals (dark blue-teal dots in fuselage window rows)
    in_window_band = (
        ((v > 0.05) & (v < 0.14) & (u > 0.20) & (u < 0.72))
        | ((v > 0.23) & (v < 0.33) & (u > 0.20) & (u < 0.72))
        | ((v > 0.65) & (v < 0.73) & (u > 0.01) & (u < 0.45))
        | ((v > 0.84) & (v < 0.91) & (u > 0.01) & (u < 0.45))
    )
    is_cabin_window = in_window_band & (lum < 0.32) & blue_dom

    # 2. Lighten dark-navy wing/tail/stabilizer islands to clean commercial-jet metallic silver-white
    wing_tail_zone = (v > 0.40) & (u > 0.30)
    navy_panel = wing_tail_zone & (lum < 0.42) & blue_dom & (~is_cabin_window)
    # Preserve flap/aileron subtle shading contrast when shifting navy -> metallic light silver-grey
    shade_var = np.clip((lum - 0.10) / 0.25, 0.0, 1.0)
    rgb[navy_panel, 0] = 0.64 + 0.14 * shade_var[navy_panel]
    rgb[navy_panel, 1] = 0.66 + 0.14 * shade_var[navy_panel]
    rgb[navy_panel, 2] = 0.70 + 0.13 * shade_var[navy_panel]

    # Also lighten the upper-right dark-blue nacelle/pylon blocks (u in 0.70..0.82, v < 0.40)
    nacelle_zone = (u > 0.70) & (u < 0.84) & (v > 0.0) & (v < 0.40)
    nacelle_navy = nacelle_zone & (lum > 0.14) & (lum < 0.45) & blue_dom
    rgb[nacelle_navy, 0] = 0.72
    rgb[nacelle_navy, 1] = 0.74
    rgb[nacelle_navy, 2] = 0.77

    # 3. Gently attenuate pure white fuselage slightly (~0.84) so midday HDR lighting stays crisp without bloom halo
    bright_white = (lum > 0.85) & (~navy_panel)
    rgb[bright_white, 0] *= 0.85
    rgb[bright_white, 1] *= 0.86
    rgb[bright_white, 2] *= 0.88

    # 4. Pack night-cabin-window emissive flag into alpha channel (0.25 = glowing cabin window, 1.0 = normal surface)
    out_alpha = np.ones((h, w), dtype=np.float32)
    out_alpha[is_cabin_window] = 0.25

    out = np.concatenate([np.clip(rgb, 0.0, 1.0), out_alpha[:, :, None]], axis=-1)
    img = Image.fromarray((out * 255.0 + 0.5).astype(np.uint8), mode="RGBA")
    return img.resize((512, 512), Image.Resampling.LANCZOS)


def main() -> int:
    if len(sys.argv) < 2:
        print("Usage: build-ai-airliner.py <path/to/A350_nologo.glb>", file=sys.stderr)
        return 2
    src_path = os.path.abspath(sys.argv[1])
    scene = trimesh.load(src_path)
    mesh = scene.to_geometry()

    # Extract original baked texture from first geometry
    g0 = next(iter(scene.geometry.values()))
    orig_tex = getattr(g0.visual.material, "baseColorTexture", None)
    if orig_tex is None:
        raise RuntimeError("Source GLB has no baseColorTexture")

    # Apply coordinate re-orientation (+X nose -> -Z forward, +Z starboard -> +X right, +Y up)
    v = np.asarray(mesh.vertices, dtype=np.float64)
    # Rotation +90 deg around Y: (x', y', z') = (z, y, -x)
    v_rot = np.column_stack([v[:, 2], v[:, 1], -v[:, 0]])

    # Normalize wingspan to TARGET_SPAN_M (58.0 m)
    span_raw = float(v_rot[:, 0].max() - v_rot[:, 0].min())
    scale = TARGET_SPAN_M / span_raw
    v_rot *= scale

    # Center X & Z around aerodynamic center, lift so lowest nacelle/fuselage clears runway deck at +0.65 m
    cx = 0.5 * (v_rot[:, 0].min() + v_rot[:, 0].max())
    cz = 0.5 * (v_rot[:, 2].min() + v_rot[:, 2].max())
    v_rot[:, 0] -= cx
    v_rot[:, 2] -= cz
    v_rot[:, 1] -= v_rot[:, 1].min() - 0.65

    mesh.vertices = v_rot
    # RotY(+90°) has det=+1 (proper rotation), preserving outward winding without flipping thin winglets

    # Compute per-vertex COLOR_0: RGB = clean fallback albedo, Alpha = aLivery mask [0..1]
    # Vertical tailfin (z > +15m, y > 6.6m, |x| < 1.3m), curved winglets (|x| > 26.2m, y > 5.0m),
    # and outer engine cowling shells (|x| in 5.8..11.2m, y in 0.8..3.4m, z in -9.2..-1.0m)
    x = v_rot[:, 0]
    y = v_rot[:, 1]
    z = v_rot[:, 2]
    is_tail = (z > 14.5) & (y > 6.5) & (np.abs(x) < 1.35)
    is_winglet = (np.abs(x) > 26.0) & (y > 4.9)
    # Outer barrel of engine cowlings (exclude dark recessed front fan face & rear exhaust cone)
    is_eng_cowl = (np.abs(x) > 5.8) & (np.abs(x) < 11.2) & (y > 0.7) & (y < 3.4) & (z > -8.6) & (z < -3.2)

    livery = np.zeros(len(v_rot), dtype=np.float32)
    livery[is_tail] = 1.0
    livery[is_winglet] = 0.92
    livery[is_eng_cowl] = 0.72

    vcols = np.empty((len(v_rot), 4), dtype=np.uint8)
    vcols[:, 0] = 224
    vcols[:, 1] = 228
    vcols[:, 2] = 232
    vcols[:, 3] = np.clip(livery * 255.0 + 0.5, 0, 255).astype(np.uint8)

    new_tex = remap_albedo_and_window_alpha(orig_tex)
    uv = np.asarray(mesh.visual.uv, dtype=np.float32)
    mat = trimesh.visual.material.PBRMaterial(
        name="AI_Airliner_A350",
        baseColorTexture=new_tex,
        baseColorFactor=[1.0, 1.0, 1.0, 1.0],
        metallicFactor=0.18,
        roughnessFactor=0.42,
        alphaMode="OPAQUE",
    )
    mesh.visual = trimesh.visual.TextureVisuals(uv=uv, material=mat)
    # Attach COLOR_0 via vertex_attributes so glTF exporter writes both TEXCOORD_0 and COLOR_0
    mesh.vertex_attributes["color"] = vcols

    out_abs = os.path.abspath(OUT_GLB)
    os.makedirs(os.path.dirname(out_abs), exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        raw_glb = os.path.join(tmp, "raw.glb")
        patched_glb = os.path.join(tmp, "patched.glb")
        webp_glb = os.path.join(tmp, "webp.glb")
        out_scene = trimesh.Scene()
        out_scene.add_geometry(mesh, node_name="AI_Airliner_A350", geom_name="AI_Airliner_A350")
        out_scene.export(raw_glb, include_normals=True)

        # Promote custom `_color` attribute to standard glTF 2.0 `COLOR_0` (normalized VEC4 UNSIGNED_BYTE)
        import json, struct
        with open(raw_glb, "rb") as f:
            data = f.read()
        magic, version, _total = struct.unpack_from("<III", data, 0)
        jlen, jtype = struct.unpack_from("<II", data, 12)
        gltf = json.loads(data[20 : 20 + jlen].decode("utf-8"))
        bin_chunk = data[20 + jlen :]
        for m_obj in gltf.get("meshes", []):
            for prim in m_obj.get("primitives", []):
                attrs = prim.get("attributes", {})
                if "_color" in attrs:
                    acc_idx = attrs.pop("_color")
                    attrs["COLOR_0"] = acc_idx
                    gltf["accessors"][acc_idx]["normalized"] = True
        jbytes = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
        while len(jbytes) % 4 != 0:
            jbytes += b" "
        new_total = 12 + 8 + len(jbytes) + len(bin_chunk)
        with open(patched_glb, "wb") as f:
            f.write(struct.pack("<IIIII", magic, version, new_total, len(jbytes), jtype))
            f.write(jbytes)
            f.write(bin_chunk)

        # Compress texture to high-quality WebP (preserving alpha cabin-window mask) + meshopt geometry
        npx = "npx.cmd" if os.name == "nt" else "npx"
        subprocess.run(
            [npx, "-y", "@gltf-transform/cli", "webp", patched_glb, webp_glb, "--quality", "88"],
            check=True,
        )
        subprocess.run(
            [npx, "-y", "@gltf-transform/cli", "meshopt", webp_glb, out_abs, "--level", "high"],
            check=True,
        )

    size_kb = os.path.getsize(out_abs) / 1024.0
    print(
        f"Built {out_abs}: {size_kb:.1f} KB, tris={len(mesh.faces)}, verts={len(v_rot)}, "
        f"span={v_rot[:,0].max()-v_rot[:,0].min():.2f}m, len={v_rot[:,2].max()-v_rot[:,2].min():.2f}m, "
        f"y=[{v_rot[:,1].min():.2f}..{v_rot[:,1].max():.2f}]m, "
        f"livery_verts(tail={is_tail.sum()}, winglet={is_winglet.sum()}, eng={is_eng_cowl.sum()})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
