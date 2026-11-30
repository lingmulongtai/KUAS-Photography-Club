"""Compact tightly packed triangle index views before trimesh assembles a GLB."""

from collections import Counter

import numpy as np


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
