"""
A small reader for Assetto Corsa's .kn5 car model container (plain, unencrypted files only).
(First written by the scouting step, scripts/car-m4/scout-b/kn5_reader.py; this copy is the one the build uses.)
It only parses bytes into Python/numpy structures; nothing in the file is executed.

    model = read_kn5(path)                       # {'version', 'textures', 'materials', 'nodes'}
    model['textures']  -> [{'name', 'data' (bytes)}]
    model['materials'] -> [{'name', 'shader', 'alpha_blend', 'alpha_tested', 'props' {name: float}, 'textures' {sampler: texture name}}]
    model['nodes']     -> flat list, parents before children:
        {'type' 1 dummy | 2 mesh | 3 skinned mesh, 'name', 'parent' index or -1, 'active', 'local' 4x4 (row-vector convention),
         'world' 4x4, and for meshes: 'pos' (n,3) 'nrm' (n,3) 'uv' (n,2) 'idx' (m,) uint16, 'material', 'visible', 'transparent', 'renderable'}

Layout (as written by the game's SDK exporter): magic 'sc6969', int32 version, [int32 if version > 5], textures, materials,
then the node tree depth-first. Positions are left-handed, Y up, Z forward, metres.
"""
import struct

import numpy as np

VERT = np.dtype([('pos', '<f4', 3), ('nrm', '<f4', 3), ('uv', '<f4', 2), ('tan', '<f4', 3)])
SKIN_VERT = np.dtype([('pos', '<f4', 3), ('nrm', '<f4', 3), ('uv', '<f4', 2), ('tan', '<f4', 3), ('w', '<f4', 4), ('b', '<f4', 4)])


class _R:
    def __init__(self, data):
        self.d = data
        self.p = 0

    def i32(self):
        v = struct.unpack_from('<i', self.d, self.p)[0]
        self.p += 4
        return v

    def f32(self):
        v = struct.unpack_from('<f', self.d, self.p)[0]
        self.p += 4
        return v

    def u8(self):
        v = self.d[self.p]
        self.p += 1
        return v

    def s(self):
        n = self.i32()
        if n < 0 or n > 4096:
            raise ValueError(f'implausible string length {n} at {self.p - 4}: not a plain kn5 (or an encrypted one)')
        v = self.d[self.p:self.p + n].decode('utf-8', 'replace')
        self.p += n
        return v


def read_kn5(path, keep_texture_data=True):
    with open(path, 'rb') as f:
        data = f.read()
    r = _R(data)
    if data[:6] != b'sc6969':
        raise ValueError('not a kn5 file')
    r.p = 6
    version = r.i32()
    if version > 5:
        r.i32()
    textures = []
    for _ in range(r.i32()):
        r.i32()  # active flag
        name = r.s()
        size = r.i32()
        textures.append({'name': name, 'size': size, 'data': data[r.p:r.p + size] if keep_texture_data else None})
        r.p += size
    materials = []
    for _ in range(r.i32()):
        m = {'name': r.s(), 'shader': r.s(), 'alpha_blend': r.u8(), 'alpha_tested': r.u8(), 'props': {}, 'textures': {}}
        if version > 4:
            r.i32()  # depth mode
        for _p in range(r.i32()):
            pn = r.s()
            m['props'][pn] = r.f32()
            r.p += 36
        for _t in range(r.i32()):
            sn = r.s()
            r.i32()  # slot
            m['textures'][sn] = r.s()
        materials.append(m)
    nodes = []

    def node(parent):
        n = {'type': r.i32(), 'name': r.s(), 'parent': parent}
        kids = r.i32()
        n['active'] = bool(r.u8())
        n['local'] = np.identity(4)
        if n['type'] == 1:
            n['local'] = np.array(struct.unpack_from('<16f', data, r.p), dtype=np.float64).reshape(4, 4)
            r.p += 64
        elif n['type'] in (2, 3):
            r.u8()  # cast shadows
            n['visible'] = bool(r.u8())
            n['transparent'] = bool(r.u8())
            dt = VERT
            if n['type'] == 3:
                for _b in range(r.i32()):
                    r.s()
                    r.p += 64
                dt = SKIN_VERT
            nv = r.i32()
            v = np.frombuffer(data, dtype=dt, count=nv, offset=r.p)
            r.p += nv * dt.itemsize
            ni = r.i32()
            n['idx'] = np.frombuffer(data, dtype='<u2', count=ni, offset=r.p)
            r.p += ni * 2
            n['material'] = r.i32()
            n['pos'], n['nrm'], n['uv'] = v['pos'], v['nrm'], v['uv']
            if n['type'] == 2:
                r.p += 28  # layer, lod in/out, bounding sphere
                n['renderable'] = bool(r.u8())
            else:
                r.p += 12
                n['renderable'] = True
        else:
            raise ValueError(f"unknown node type {n['type']} at {r.p}")
        n['world'] = n['local'] if parent < 0 else n['local'] @ nodes[parent]['world']
        nodes.append(n)
        me = len(nodes) - 1
        for _k in range(kids):
            node(me)

    node(-1)
    return {'version': version, 'textures': textures, 'materials': materials, 'nodes': nodes, 'bytes_read': r.p, 'bytes': len(data)}


def path_of(nodes, i):
    names = []
    while i >= 0:
        names.append(nodes[i]['name'])
        i = nodes[i]['parent']
    return '/'.join(reversed(names))


if __name__ == '__main__':
    import sys
    m = read_kn5(sys.argv[1], keep_texture_data=False)
    tris = sum(len(n['idx']) // 3 for n in m['nodes'] if n['type'] != 1)
    print(f"version {m['version']}  textures {len(m['textures'])}  materials {len(m['materials'])}  nodes {len(m['nodes'])}  triangles {tris}  read {m['bytes_read']}/{m['bytes']} bytes")
    depth_limit = int(sys.argv[2]) if len(sys.argv) > 2 else 3
    for i, n in enumerate(m['nodes']):
        d = path_of(m['nodes'], i).count('/')
        if n['type'] == 1 and d <= depth_limit:
            sub = sum(len(k['idx']) // 3 for j, k in enumerate(m['nodes']) if k['type'] != 1 and path_of(m['nodes'], j).startswith(path_of(m['nodes'], i) + '/'))
            print(f"{'  ' * d}{n['name']}  ({sub} tris below){'' if n['active'] else '  [inactive]'}")
    print('materials:')
    for mat in m['materials']:
        print(f"   {mat['name']:40s} {mat['shader']:34s} blend={mat['alpha_blend']} test={mat['alpha_tested']} tx={mat['textures'].get('txDiffuse', '')}")
