"""Lossless GLB packing for generated landmarks."""

import subprocess
from collections import Counter
from io import BytesIO
from pathlib import Path

import numpy as np
from PIL import Image


def compact_triangle_indices(buffers, tree):
    accessors = list(tree['accessors'].values())
    keys = list(buffers)
    uses = Counter(a['bufferView'] for a in accessors if 'bufferView' in a)
    uses.update(image['bufferView'] for image in tree.get('images', []) if 'bufferView' in image)
    indices = {p['indices'] for mesh in tree['meshes'] for p in mesh['primitives'] if 'indices' in p}
    for index in indices:
        accessor = accessors[index]
        view = accessor.get('bufferView')
        if (accessor['componentType'] != 5125 or accessor['type'] != 'SCALAR' or
                accessor.get('byteOffset', 0) or uses[view] != 1):
            continue
        key = keys[view]
        raw = buffers[key]
        if len(raw) != 4 * accessor['count'] or not raw:
            continue
        values = np.frombuffer(raw, dtype='<u4')
        # glTF reserves the largest value of each index type for primitive restart.
        if values.max() >= 65535:
            continue
        compact = values.astype('<u2').tobytes()
        buffers[key] = compact + bytes(-len(compact) % 4)
        accessor['componentType'] = 5123


def pack_landmark(glb, attributes=None):
    command = ['node', str(Path(__file__).with_name('pack-landmark.mjs'))]
    if attributes is not None:
        command.extend(['--attributes', *attributes])
    return subprocess.run(command, input=glb, stdout=subprocess.PIPE, check=True).stdout


def lossless_photo_textures(buffers, tree):
    keys = list(buffers)
    webp = set()
    for i, image in enumerate(tree.get('images', [])):
        if image.get('mimeType') != 'image/png':
            continue
        key = keys[image['bufferView']]
        original = buffers[key]
        output = BytesIO()
        with Image.open(BytesIO(original)) as photo:
            photo.save(output, format='WEBP', lossless=True, method=6, exact=True,
                       icc_profile=photo.info.get('icc_profile', b''))
        encoded = output.getvalue()
        if len(encoded) >= len(original):
            continue
        buffers[key] = encoded + bytes(-len(encoded) % 4)
        image['mimeType'] = 'image/webp'
        webp.add(i)
    if webp:
        extension = 'EXT_texture_webp'
        for texture in tree['textures']:
            if texture.get('source') in webp:
                texture.setdefault('extensions', {})[extension] = {'source': texture.pop('source')}
        for field in ('extensionsUsed', 'extensionsRequired'):
            extensions = tree.setdefault(field, [])
            if extension not in extensions:
                extensions.append(extension)


def export_landmark(scene, path, *, attributes=None, photo_textures=False):
    def prepare(buffers, tree):
        compact_triangle_indices(buffers, tree)
        if photo_textures:
            lossless_photo_textures(buffers, tree)

    glb = scene.export(file_type='glb', include_normals=True, buffer_postprocessor=prepare)
    path.write_bytes(pack_landmark(glb, attributes))
