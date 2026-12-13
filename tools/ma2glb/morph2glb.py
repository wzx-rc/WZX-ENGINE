"""GLB du Builder pour l'ork CLASSIC <-> BRUTE (même rig que le V5, mesh et textures du dossier ORK BODY).

    python3 morph2glb.py ORK_V5.ma "<ORK BODY>" morph_data.json ork_boy.glb [--body-tris 600000 --head-tris 240000]

Lit :
  - le rig (noms, parents, bind) et les poids du low dans le .ma du V5 (même squelette, même ordre de sommets) ;
  - <ORK BODY>/10_PLASMA_BUILDER/ORK_CLASSIC|ORK_BRUTE : BODY/HEAD _BaseMesh et _HightPoly (même topologie, même ordre
    de sommets entre CLASSIC et BRUTE) ;
  - <ORK BODY>/BASEMESH.obj (« Dents » : yeux + dents CLASSIC), 01_BRIDGE/BRUTE_Eyes.obj,
    10_PLASMA_BUILDER/DENTS/ORK_BRUTE_TEETH_MidMesh.obj ;
  - morph_data.json (positions BRUTE des joints, tools/ma2glb/morphdata.py).
Écrit chaque mesh en CLASSIC avec une cible de morph « BRUTE » (positions et normales) ; les high-poly sont réduits avec
meshoptimizer (sommets gardés = sous-ensemble, donc la cible BRUTE reste exacte). Les dents n'ont pas la même topologie :
TEETH (CLASSIC) et TEETH_BRUTE suivent chacune la déformation de la tête et le Builder passe de l'une à l'autre à 50 %.
extras.morph = { name, joints: {joint: [x, y, z] BRUTE, cm}, teeth: {classic, brute, switch} }.
"""
import argparse, json, os, subprocess, sys, tempfile, time
import numpy as np
from scipy.spatial import cKDTree

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ma2glb import MaScene, read_rig, split_uv, closest_map, interp, write_glb   # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))


def read_obj(path):
    """OBJ rapide (numpy) : P, triangles (sommets), UV, triangles (UV). Polygones en éventail."""
    v, vt, faces = [], [], []
    with open(path, 'rb') as f:
        for line in f:
            if line.startswith(b'v '): v.append(line[2:])
            elif line.startswith(b'vt '): vt.append(line[3:])
            elif line.startswith(b'f '): faces.append(line[2:].split())
    P = np.array(b' '.join(v).split(), float).reshape(-1, 3)
    UV = np.array(b' '.join(x.split()[0] + b' ' + x.split()[1] for x in vt).split(), float).reshape(-1, 2) if vt else np.zeros((1, 2))
    tv, tu = [], []
    for c in faces:
        c = [x.split(b'/') for x in c]
        vi = [int(x[0]) - 1 for x in c]
        ui = [int(x[1]) - 1 if len(x) > 1 and x[1] else 0 for x in c]
        for k in range(1, len(vi) - 1):
            tv.append((vi[0], vi[k], vi[k + 1])); tu.append((ui[0], ui[k], ui[k + 1]))
    return P, np.array(tv, np.int64), UV, np.array(tu, np.int64)


def normals(P, T, group):
    """Normales lisses par sommet ; les sommets d'un même groupe (même sommet d'origine, coutures d'UV) partagent la leur."""
    fn = np.cross(P[T[:, 1]] - P[T[:, 0]], P[T[:, 2]] - P[T[:, 0]])
    G = np.zeros((group.max() + 1, 3))
    for k in range(3):
        np.add.at(G, group[T[:, k]], fn)
    N = G[group]
    return N / np.maximum(np.linalg.norm(N, axis=1, keepdims=True), 1e-20)


def follow(src, dst, query, k=12):
    """Déplacement IDW (k voisins) du champ src -> dst, appliqué aux points query (dents qui suivent la tête)."""
    d, i = cKDTree(src).query(query, k)
    w = 1.0 / (d ** 2 + 1e-4); w /= w.sum(1, keepdims=True)
    return query + (w[..., None] * (dst - src)[i]).sum(1)


def subset(T, keep):
    """Triangles dont les 3 sommets sont dans keep (bool), réindexés ; et l'index des sommets gardés."""
    m = keep[T].all(1)
    idx = np.nonzero(keep)[0]
    remap = np.full(len(keep), -1); remap[idx] = np.arange(len(idx))
    return remap[T[m]], idx, m


def mesh(name, part, mat, Pc, Pb, Tv, UV, Tu, W, morph='BRUTE'):
    """Mesh low (sans réduction) : sommets séparés aux coutures, cible de morph positions + normales."""
    vi, uv, _, Tn = split_uv(Pc, Tv, UV, Tu)
    P, Q = Pc[vi], Pb[vi]
    N, NB = normals(P, Tn, vi), normals(Q, Tn, vi)
    return dict(name=name, part=part, mat=mat, P=P, N=N, UV=uv, T=Tn, W=W[vi], morphs=[(morph, Q - P, NB - N)])


def simplified(name, part, mat, Pc, Pb, Tv, UV, Tu, tris, tmp, weights, morph='BRUTE'):
    """Mesh high réduit à ~tris triangles (meshoptimizer), cible de morph exacte sur les sommets gardés."""
    vi, uv, _, Tn = split_uv(Pc, Tv, UV, Tu)
    if tris < len(Tn):
        base = os.path.join(tmp, name)
        Pc[vi].astype(np.float32).tofile(base + '.pos'); uv.astype(np.float32).tofile(base + '.uv')
        Tn.astype(np.uint32).tofile(base + '.idx')
        out = subprocess.run(['node', os.path.join(HERE, 'simplify_ix.mjs'), tmp, name, str(int(tris))], capture_output=True, text=True, cwd=HERE)
        if out.returncode:
            raise RuntimeError(out.stderr)
        print('  ' + out.stdout.strip())
        Tn = np.fromfile(base + '.out', np.uint32).astype(np.int64).reshape(-1, 3)
    used = np.unique(Tn)
    remap = np.full(len(vi), -1); remap[used] = np.arange(len(used))
    T = remap[Tn]; vk = vi[used]
    P, Q = Pc[vk], Pb[vk]
    N, NB = normals(P, T, vk), normals(Q, T, vk)
    return dict(name=name, part=part, mat=mat, P=P, N=N, UV=uv[used], T=T, W=weights(P), morphs=[(morph, Q - P, NB - N)])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('ma'); ap.add_argument('ork_dir'); ap.add_argument('morph_json'); ap.add_argument('glb')
    ap.add_argument('--body-tris', type=int, default=600000)
    ap.add_argument('--head-tris', type=int, default=240000)
    ap.add_argument('--teeth-tris', type=int, default=26000)
    a = ap.parse_args()
    t0 = time.time()
    D = json.load(open(a.morph_json))
    R = read_rig(MaScene(a.ma))
    joints, parents, bind, nj, head = R['joints'], R['parents'], R['bind'], R['nj'], R['head']
    Wlow = R['body'][4]
    pb = os.path.join(a.ork_dir, '10_PLASMA_BUILDER')
    f = lambda side, part, lod: os.path.join(pb, 'ORK_' + side, 'ORK_%s_%s_%s.obj' % (side, part, lod))

    def rigid(n):   # tout sur le joint head
        W = np.zeros((n, nj)); W[:, head] = 1
        return W

    # ---- low : corps (poids du V5 par sommet), tête
    Pc, Tv, UV, Tu = read_obj(f('CLASSIC', 'BODY', 'BaseMesh'))
    Pb = read_obj(f('BRUTE', 'BODY', 'BaseMesh'))[0]
    if len(Pc) != len(Wlow) or len(Pb) != len(Pc):
        raise SystemExit('corps : %d / %d sommets, poids V5 %d' % (len(Pc), len(Pb), len(Wlow)))
    gap = np.linalg.norm(Pc - R['body'][0], axis=1).max()
    print('BODY_low %d sommets, écart au low du V5 %.3f cm, morph max %.2f cm' % (len(Pc), gap, np.linalg.norm(Pb - Pc, axis=1).max()))
    if gap > 1.0:
        raise SystemExit('ordre des sommets du corps différent du V5')
    body_low = (Pc, Tv)
    meshes = [mesh('BODY_low', 'low', 'body', Pc, Pb, Tv, UV, Tu, Wlow)]
    Hc, HTv, HUV, HTu = read_obj(f('CLASSIC', 'HEAD', 'BaseMesh'))
    Hb = read_obj(f('BRUTE', 'HEAD', 'BaseMesh'))[0]
    meshes.append(mesh('HEAD_low', 'low', 'head', Hc, Hb, HTv, HUV, HTu, rigid(len(Hc))))
    print('HEAD_low %d sommets' % len(Hc))

    # ---- yeux et dents CLASSIC (Dents de BASEMESH.obj), yeux BRUTE, dents BRUTE (mid mesh réduit)
    Dp, DTv, DUV, DTu = read_obj(os.path.join(a.ork_dir, 'BASEMESH.obj'))
    e0, e1 = D['dents']['eyes_verts']
    eye = np.zeros(len(Dp), bool); eye[e0:e1] = True
    ET, eidx, em = subset(DTv, eye)
    TT, tidx, tm = subset(DTv, ~eye)
    Eb = read_obj(os.path.join(a.ork_dir, '01_BRIDGE', 'BRUTE_Eyes.obj'))[0]
    if len(Eb) != len(eidx):
        raise SystemExit('yeux BRUTE : %d sommets, CLASSIC %d' % (len(Eb), len(eidx)))
    print('EYES %d sommets, morph max %.2f cm' % (len(eidx), np.linalg.norm(Eb - Dp[eidx], axis=1).max()))
    meshes.append(mesh('EYES', 'head', 'eyes', Dp[eidx], Eb, ET, DUV, DTu[em], rigid(len(eidx))))
    Tc = Dp[tidx]
    meshes.append(mesh('TEETH', 'head', 'teeth', Tc, follow(Hc, Hb, Tc), TT, DUV, DTu[tm], rigid(len(tidx))))
    print('TEETH %d sommets (suivent la tête)' % len(tidx))
    with tempfile.TemporaryDirectory() as tmp:
        Bp, BTv, BUV, BTu = read_obj(os.path.join(pb, 'DENTS', 'ORK_BRUTE_TEETH_MidMesh.obj'))
        tb = simplified('TEETH_BRUTE', 'head', 'teeth', Bp, follow(Hb, Hc, Bp), BTv, BUV, BTu, a.teeth_tris, tmp,
                        lambda P: rigid(len(P)), morph='CLASSIC')
        meshes.append(tb)
        print('TEETH_BRUTE %d -> %d sommets' % (len(Bp), len(tb['P'])))

        # ---- high-poly
        for part, label, mat, tris in (('BODY', 'BODY_high', 'body', a.body_tris), ('HEAD', 'HEAD_high', 'head', a.head_tris)):
            t1 = time.time()
            Pc, Tv, UV, Tu = read_obj(f('CLASSIC', part, 'HightPoly'))
            Pb = read_obj(f('BRUTE', part, 'HightPoly'))[0]
            if len(Pb) != len(Pc):
                raise SystemExit('%s high : %d / %d sommets' % (part, len(Pc), len(Pb)))
            if part == 'BODY':
                def wfun(P):
                    tri, bary, dist = closest_map(P, *body_low)
                    print('  écart high/low : moyen %.3f cm, max %.3f cm' % (dist.mean(), dist.max()))
                    return interp(Wlow, body_low[1], tri, bary)
            else:
                wfun = lambda P: rigid(len(P))
            m = simplified(label, 'high', mat, Pc, Pb, Tv, UV, Tu, tris, tmp, wfun)
            meshes.append(m)
            print('%s : %d -> %d sommets, %d tris (%.1fs)' % (label, len(Pc), len(m['P']), len(m['T']), time.time() - t1))
            del Pc, Pb, Tv, UV, Tu

    eyes = next(m['P'] for m in meshes if m['name'] == 'EYES')
    bj = {n: D['brute'].get(n) for n in joints}
    missing = [n for n, v in bj.items() if v is None]
    if missing:
        raise SystemExit('joints sans position BRUTE : %s' % missing)
    extras = dict(units='cm', source='ORK BODY (CLASSIC/BRUTE) + rig ' + os.path.basename(a.ma), rig='v3',
                  floor=float(min(m['P'][:, 1].min() for m in meshes if m['part'] != 'head')),
                  eyeHeight=float(eyes[:, 1].mean()),
                  textures=dict(body='BODY', head='HEAD'),
                  morph=dict(name='BRUTE', joints=bj, teeth=dict(classic='TEETH', brute='TEETH_BRUTE', switch=0.5)))
    write_glb(a.glb, joints, parents, bind, meshes, extras)
    print('écrit %s (%.1f Mo, %.1fs)' % (a.glb, os.path.getsize(a.glb) / 1e6, time.time() - t0))


if __name__ == '__main__':
    main()
