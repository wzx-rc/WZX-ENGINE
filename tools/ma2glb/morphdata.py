"""Données du morph CLASSIC -> BRUTE de l'ork, communes à Maya (OrkMorph/build_rig.py) et au Builder (morph2glb.py).

    python morphdata.py ORK_V5.ma <dossier 10_PLASMA_BUILDER> <Dents.obj> morph_data.json

- rig : squelette et poids du basemesh du corps lus dans le .ma du rig (inchangé) ; le basemesh CLASSIC a la même
  topologie (mêmes sommets, même ordre) que celui du rig, les poids passent donc par indice ;
- positions BRUTE des joints : champ de déplacement (BRUTE - CLASSIC) des basemesh corps + tête, interpolé à chaque
  joint par pondération inverse de la distance sur les sommets skinnés sur ce joint (et son parent), puis symétrisé ;
- Dents (scène Maya : yeux + dents CLASSIC dans un seul mesh) : faces des yeux et des dents, pour les séparer.
"""
import argparse, json, os, sys
import numpy as np
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ma2glb import MaScene, read_rig, read_obj  # noqa: E402


def brute_joints(parents, Jc, Pc, Pb, W, extra=None, k=32):
    """Jc (n,3) joints CLASSIC ; Pc/Pb (V,3) basemesh classic/brute ; W (V,n) poids ; extra {i: (Pc2, Pb2)} sommets
    rigides en plus (tête sur le joint head). Rend Jb (n,3)."""
    n = len(Jc); D = Pb - Pc; Jb = Jc.copy()
    depth = lambda i: 0 if parents[i] < 0 else 1 + depth(parents[i])
    for i in sorted(range(n), key=depth):
        p = parents[i]
        has_extra = bool(extra and i in extra)
        if W[:, i].max() < 0.05 and not has_extra:
            Jb[i] = Jc[i] + (Jb[p] - Jc[p] if p >= 0 else 0)      # joint non skinné (bouts) : suit son parent
            continue
        w = W[:, i] + (W[:, p] if p >= 0 else 0)
        sel = np.where(w > 0.05)[0]
        Ps, Ds, ws = Pc[sel], D[sel], w[sel]
        if has_extra:
            a, b = extra[i]; Ps = np.vstack([Ps, a]); Ds = np.vstack([Ds, b - a]); ws = np.r_[ws, np.ones(len(a))]
        d2 = ((Ps - Jc[i]) ** 2).sum(1)
        kk = min(k, len(d2)); idx = np.argpartition(d2, kk - 1)[:kk]
        wt = ws[idx] / (d2[idx] + 1e-4)
        Jb[i] = Jc[i] + (Ds[idx] * wt[:, None]).sum(0) / wt.sum()
    return Jb


def symmetrize(names, J, Jc):
    """Moyenne gauche / droite (x -> -x) ; les joints du milieu gardent leur x CLASSIC."""
    out = J.copy(); idx = {n: i for i, n in enumerate(names)}
    for i, n in enumerate(names):
        if n.endswith('_l') and n[:-2] + '_r' in idx:
            j = idx[n[:-2] + '_r']
            m = (J[i] + J[j] * [-1, 1, 1]) / 2
            out[i] = m; out[j] = m * [-1, 1, 1]
        elif not n.endswith('_r'):
            out[i, 0] = Jc[i, 0]
    return out


def face_split(P, Tv_faces):
    """Composantes connexes du mesh Dents : celles au-dessus de y = 27.5 cm sont les yeux."""
    n = len(P)
    rows, cols = [], []
    for f in Tv_faces:
        for a, b in zip(f, f[1:] + f[:1]):
            rows.append(a); cols.append(b)
    nc, lab = connected_components(coo_matrix((np.ones(len(rows)), (rows, cols)), shape=(n, n)), directed=False)
    eye = np.zeros(n, bool)
    for c in range(nc):
        idx = np.where(lab == c)[0]
        if P[idx][:, 1].min() > 27.5:
            eye[idx] = True
    eye_faces = [i for i, f in enumerate(Tv_faces) if eye[f[0]]]
    teeth_faces = [i for i, f in enumerate(Tv_faces) if not eye[f[0]]]
    return np.where(eye)[0], eye_faces, teeth_faces


def obj_faces(path):
    """Faces (polygones, indices de sommets) d'un OBJ, dans l'ordre du fichier (= ordre des faces Maya)."""
    F = []
    with open(path) as f:
        for line in f:
            if line.startswith('f '):
                F.append([int(x.split('/')[0]) - 1 for x in line.split()[1:]])
    return F


def compute(ma, pb_dir, dents_obj):
    sc = MaScene(ma)
    R = read_rig(sc)
    names, parents, bind = R['joints'], R['parents'], R['bind']
    W = R['body'][4]
    Jc = np.array([m[:3, 3] for m in bind])
    rd = lambda f: np.asarray(read_obj(os.path.join(pb_dir, f))[0], float)
    cb, bb = rd('ORK_CLASSIC/ORK_CLASSIC_BODY_BaseMesh.obj'), rd('ORK_BRUTE/ORK_BRUTE_BODY_BaseMesh.obj')
    ch, bh = rd('ORK_CLASSIC/ORK_CLASSIC_HEAD_BaseMesh.obj'), rd('ORK_BRUTE/ORK_BRUTE_HEAD_BaseMesh.obj')
    assert len(cb) == len(W), 'le basemesh CLASSIC n\'a pas la topologie du rig (%d / %d sommets)' % (len(cb), len(W))
    gap = np.abs(cb - R['body'][0]).max()
    print('basemesh CLASSIC vs rig : écart max %.3f cm (même ordre de sommets)' % gap)
    Jb = brute_joints(parents, Jc, cb, bb, W, extra={R['head']: (ch, bh)})
    Jb = symmetrize(names, Jb, Jc)
    Pd = np.asarray(read_obj(dents_obj)[0], float)
    eyes_v, eye_faces, teeth_faces = face_split(Pd, obj_faces(dents_obj))
    print('Dents : %d sommets, yeux %d sommets / %d faces, dents %d faces' % (len(Pd), len(eyes_v), len(eye_faces), len(teeth_faces)))
    infl = [i for i in range(len(names)) if W[:, i].max() > 0]
    weights = [[[infl.index(i), round(float(W[v, i]), 5)] for i in np.nonzero(W[v] > 1e-5)[0]] for v in range(len(W))]
    return dict(
        version=1, units='cm',
        joints=names, parents=parents,
        classic={n: Jc[i].round(5).tolist() for i, n in enumerate(names)},
        brute={n: Jb[i].round(5).tolist() for i, n in enumerate(names)},
        poles=dict(elbow_pv_l_grp='lowerarm_l', elbow_pv_r_grp='lowerarm_r', knee_pv_l_grp='calf_l', knee_pv_r_grp='calf_r'),
        influences=[names[i] for i in infl], weights=weights,
        dents=dict(nverts=len(Pd), eyes_verts=[int(eyes_v.min()), int(eyes_v.max()) + 1] if len(eyes_v) else None,
                   eye_faces=eye_faces, teeth_faces=teeth_faces),
    ), dict(names=names, parents=parents, Jc=Jc, Jb=Jb, W=W)


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('ma'); ap.add_argument('pb_dir'); ap.add_argument('dents_obj'); ap.add_argument('out')
    a = ap.parse_args()
    data, _ = compute(a.ma, a.pb_dir, a.dents_obj)
    with open(a.out, 'w') as f:
        json.dump(data, f, separators=(',', ':'))
    mv = {n: float(np.linalg.norm(np.subtract(data['brute'][n], data['classic'][n]))) for n in data['joints']}
    print('écrit %s ; déplacement des joints : moyen %.2f cm, max %.2f cm (%s)' % (a.out, np.mean(list(mv.values())), max(mv.values()), max(mv, key=mv.get)))
