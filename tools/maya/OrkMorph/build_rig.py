"""OrkMorph : rig de l'ork sur les basemesh CLASSIC + morphologie BRUTE pilotée par un seul attribut.

Dans la scène ORK BODY.mb (rig ORK_BODY_V5, sources ORK_BASE_BaseMesh = CLASSIC et BRUTE_BASEMESH = BRUTE) :
  build(data_json)   construit tout (annulable en un Ctrl+Z) ;
  check()            vérifie à 0 et à 1 que les mesh et les joints tombent exactement sur CLASSIC / BRUTE.

Ce que build() fait :
  1. attribut main_ctrl.morphBrute (0 = CLASSIC, 1 = BRUTE) ;
  2. GEO_MORPH : copies des basemesh CLASSIC (ORK_Body, ORK_Head, ORK_Eyes et ORK_Teeth_CLASSIC séparés de Dents)
     + ORK_Teeth_BRUTE ; l'ancien mesh du rig V5 passe, caché, dans GEO_V5_OLD (rien n'est supprimé) ;
  3. blendShapes (avant le skin) : corps, tête, yeux vers BRUTE. Les dents n'ont pas la même topologie : chaque jeu
     de dents suit la déformation de la tête (champ de déplacement de la tête) et on passe de l'un à l'autre à 50 % ;
  4. squelette : chaque joint et chaque groupe de contrôleur (_grp, poignées d'IK) glisse de sa place CLASSIC à sa
     place BRUTE (blendColors sur translate), les rotations ne changent pas : les contrôleurs suivent les os ;
  5. skin : corps avec les poids du rig V5 (même topologie), tête / yeux / dents rigides sur « head » ; les
     bindPreMatrix sont branchées sur un squelette de repos (MORPH_REST) qui suit le même morph : au repos le mesh
     est exactement le blendShape, en pose il tourne autour des nouveaux pivots.
"""
import json, math
import maya.cmds as cmds
import maya.api.OpenMaya as om
import maya.api.OpenMayaAnim as oma

ATTR = 'morphBrute'
RIG = '|ORK_BODY_V5'
SRC = dict(body='|ORK_BASE_BaseMesh|Body', head='|ORK_BASE_BaseMesh|Head', dents='|ORK_BASE_BaseMesh|Dents',
           bbody='|BRUTE_BASEMESH|BRUTE_Body', bhead='|BRUTE_BASEMESH|BRUTE_HEad', beyes='|BRUTE_BASEMESH|BRUTE_Eyes',
           bteeth='|BRUTE_BASEMESH|BRUTE_Teeth')
XYZ = ('x', 'y', 'z')


def log(msg):
    print('[OrkMorph] ' + msg)


# ---------------------------------------------------------------- utilitaires
def dag(name):
    sl = om.MSelectionList(); sl.add(name); return sl.getDagPath(0)


def shape_of(xf):
    return [s for s in cmds.listRelatives(xf, s=True, f=True) or [] if not cmds.getAttr(s + '.intermediateObject')][0]


def world_points(xf):
    return om.MFnMesh(dag(shape_of(xf))).getPoints(om.MSpace.kWorld)


def set_world_points(xf, pts):
    om.MFnMesh(dag(shape_of(xf))).setPoints(om.MPointArray(pts), om.MSpace.kWorld)


def wpos(n):
    return om.MVector(cmds.xform(n, q=True, ws=True, rp=True))


def wmat(n):
    return om.MMatrix(cmds.xform(n, q=True, ws=True, m=True))


def free_translate(n):
    for a in ['t'] + ['t' + c for c in XYZ]:
        if cmds.listConnections(n + '.' + a, s=True, d=False) or cmds.getAttr(n + '.' + a, lock=True):
            return False
    return True


def ranges(ids):
    """[0,1,2,5,6] -> ['0:2', '5:6'] (sélection compacte de composants)."""
    out, s = [], None
    for i in sorted(ids):
        if s is None: s = p = i
        elif i == p + 1: p = i
        else: out.append('%d:%d' % (s, p)); s = p = i
    if s is not None: out.append('%d:%d' % (s, p))
    return out


def clean_dup(src, name, parent):
    d = cmds.duplicate(src, n=name, rr=True)[0]
    d = cmds.parent(d, parent)[0]
    for s in cmds.listRelatives(d, s=True, f=True) or []:
        if cmds.getAttr(s + '.intermediateObject'): cmds.delete(s)
    cmds.delete(d, ch=True)
    for a in [x + c for x in 'trs' for c in XYZ] + ['v']:
        cmds.setAttr(d + '.' + a, lock=False)
    cmds.setAttr(d + '.v', 1)
    return cmds.ls(d, long=True)[0]


def blend_translate(node, tc, tb, src_attr, name):
    bc = cmds.createNode('blendColors', n=name)
    cmds.setAttr(bc + '.color1', *tb, type='double3')
    cmds.setAttr(bc + '.color2', *tc, type='double3')
    cmds.connectAttr(src_attr, bc + '.blender')
    cmds.connectAttr(bc + '.output', node + '.translate', f=True)
    return bc


# ---------------------------------------------------------------- champ de déplacement (dents qui suivent la tête)
class Field(object):
    """Déplacement interpolé (inverse de la distance, k voisins) depuis des paires de points source -> cible."""

    def __init__(self, src, dst, cell=0.6, k=12):
        self.src = [(p.x, p.y, p.z) for p in src]
        self.d = [(b.x - a.x, b.y - a.y, b.z - a.z) for a, b in zip(src, dst)]
        self.cell, self.k, self.grid = cell, k, {}
        for i, (x, y, z) in enumerate(self.src):
            self.grid.setdefault((int(math.floor(x / cell)), int(math.floor(y / cell)), int(math.floor(z / cell))), []).append(i)

    def __call__(self, p):
        c = self.cell; cx, cy, cz = int(math.floor(p.x / c)), int(math.floor(p.y / c)), int(math.floor(p.z / c))
        r, cand = 1, []
        while len(cand) < self.k * 2 and r < 40:
            cand = [i for dx in range(-r, r + 1) for dy in range(-r, r + 1) for dz in range(-r, r + 1)
                    for i in self.grid.get((cx + dx, cy + dy, cz + dz), ())]
            r += 1
        best = sorted(((self.src[i][0] - p.x) ** 2 + (self.src[i][1] - p.y) ** 2 + (self.src[i][2] - p.z) ** 2, i) for i in cand)[:self.k]
        sw, v = 0.0, [0.0, 0.0, 0.0]
        for d2, i in best:
            w = 1.0 / (d2 + 1e-4); sw += w
            for a in range(3): v[a] += w * self.d[i][a]
        return om.MVector(v[0] / sw, v[1] / sw, v[2] / sw)


def follow(src, dst, query, k=12):
    """Points de query déplacés par le champ src -> dst (numpy si dispo, sinon Field en pur Python)."""
    try:
        import numpy as np
    except ImportError:
        f = Field(src, dst, k=k)
        return [p + f(p) for p in query]
    S = np.array([(p.x, p.y, p.z) for p in src]); Dd = np.array([(p.x, p.y, p.z) for p in dst]) - S
    Q = np.array([(p.x, p.y, p.z) for p in query])
    m = np.all((S >= Q.min(0) - 4.0) & (S <= Q.max(0) + 4.0), axis=1)
    if m.sum() > k * 4:
        S, Dd = S[m], Dd[m]
    out = np.empty_like(Q)
    for i in range(0, len(Q), 512):
        q = Q[i:i + 512]
        d2 = ((q[:, None, :] - S[None, :, :]) ** 2).sum(-1)
        idx = np.argpartition(d2, k, axis=1)[:, :k]
        w = 1.0 / (np.take_along_axis(d2, idx, 1) + 1e-4)
        w /= w.sum(1, keepdims=True)
        out[i:i + 512] = q + (w[..., None] * Dd[idx]).sum(1)
    return [om.MPoint(*map(float, p)) for p in out]


IKCHAIN = {'lowerarm': ('upperarm', 'hand'), 'calf': ('thigh', 'foot')}


def chain_frame(a, b, c):
    x = (c - a).normal(); z = (x ^ (b - a)).normal()
    return x, z ^ x, z


# ---------------------------------------------------------------- construction
def build(data_path, ctrl='main_ctrl'):
    with open(data_path) as f:
        D = json.load(f)
    for k, n in SRC.items():
        if not cmds.objExists(n): raise RuntimeError('introuvable : %s' % n)
    if cmds.objExists('MORPH_REST'):
        raise RuntimeError('OrkMorph est déjà construit dans cette scène (MORPH_REST existe)')
    ctrl = cmds.ls(ctrl, long=True)[0]
    cmds.undoInfo(openChunk=True, chunkName='OrkMorph')
    try:
        # pose de repos le temps de la construction (contrôleurs à zéro), remise à la fin
        saved = {}
        for c in cmds.ls('*_ctrl', type='transform', long=True) or []:
            for a in [x + y for x in 'tr' for y in XYZ]:
                p = c + '.' + a
                if cmds.getAttr(p, settable=True) and abs(cmds.getAttr(p)) > 1e-9:
                    saved[p] = cmds.getAttr(p); cmds.setAttr(p, 0)
        if not cmds.attributeQuery(ATTR, node=ctrl, exists=True):
            cmds.addAttr(ctrl, ln=ATTR, nn='Morph BRUTE', at='double', min=0, max=1, dv=0, k=True)
        cmds.setAttr(ctrl + '.' + ATTR, 0)
        morph = ctrl + '.' + ATTR

        # ---- 2. géométrie
        geo = RIG + '|GEO'
        old = cmds.group(em=True, n='GEO_V5_OLD', p=geo)
        for n in (geo + '|BODY_BASEMESH_V5', geo + '|HEAD1'):
            if cmds.objExists(n): cmds.parent(n, old)
        cmds.setAttr(old + '.v', 0)
        g = cmds.ls(cmds.group(em=True, n='GEO_MORPH', p=geo), long=True)[0]
        body = clean_dup(SRC['body'], 'ORK_Body', g)
        head = clean_dup(SRC['head'], 'ORK_Head', g)
        eyes = clean_dup(SRC['dents'], 'ORK_Eyes', g)
        teeth_c = clean_dup(SRC['dents'], 'ORK_Teeth_CLASSIC', g)
        teeth_b = clean_dup(SRC['bteeth'], 'ORK_Teeth_BRUTE', g)
        dn = D['dents']
        cmds.delete(['%s.f[%s]' % (eyes, r) for r in ranges(dn['teeth_faces'])])
        cmds.delete(['%s.f[%s]' % (teeth_c, r) for r in ranges(dn['eye_faces'])])
        cmds.delete(eyes, teeth_c, ch=True)
        e0, e1 = dn['eyes_verts']
        dents_pts = world_points(SRC['dents'])
        ep, tp = world_points(eyes), world_points(teeth_c)
        if len(ep) != e1 - e0 or len(tp) != dn['nverts'] - (e1 - e0):
            raise RuntimeError('découpe de Dents inattendue : %d yeux / %d dents' % (len(ep), len(tp)))
        err = max(max((ep[i] - dents_pts[e0 + i]).length() for i in range(0, len(ep), 97)),
                  max((tp[i] - dents_pts[(e1 if e0 == 0 else 0) + i]).length() for i in range(0, len(tp), 97)))
        if err > 1e-3:
            raise RuntimeError('ordre des sommets de Dents inattendu après découpe (écart %.4f)' % err)
        for n in ('|ORK_BASE_BaseMesh', '|BRUTE_BASEMESH'):
            cmds.setAttr(n + '.v', 0)
        log('géométrie : corps %d, tête %d, yeux %d, dents CLASSIC %d / BRUTE %d sommets' % (
            len(world_points(body)), len(world_points(head)), len(ep), len(tp), len(world_points(teeth_b))))

        # ---- 3. cibles des dents (suivent la tête) et blendShapes
        sysg = RIG + '|RIG|RIG_SYSTEMS'
        mg = cmds.ls(cmds.group(em=True, n='MORPH', p=sysg), long=True)[0]
        tg = cmds.ls(cmds.group(em=True, n='MORPH_TARGETS', p=mg), long=True)[0]
        cmds.setAttr(mg + '.v', 0)
        hc, hb = world_points(head), world_points(SRC['bhead'])
        t_cb = clean_dup(teeth_c, 'ORK_Teeth_CLASSIC_toBRUTE', tg)
        set_world_points(t_cb, follow(hc, hb, world_points(teeth_c)))
        t_bc = clean_dup(teeth_b, 'ORK_Teeth_BRUTE_toCLASSIC', tg)
        set_world_points(t_bc, follow(hb, hc, world_points(teeth_b)))
        bs = {}
        for base, target, nm in ((body, SRC['bbody'], 'ORK_Body_BRUTE'), (head, SRC['bhead'], 'ORK_Head_BRUTE'),
                                 (eyes, SRC['beyes'], 'ORK_Eyes_BRUTE'), (teeth_c, t_cb, 'ORK_Teeth_CLASSIC_BRUTE'),
                                 (teeth_b, t_bc, 'ORK_Teeth_BRUTE_CLASSIC')):
            bs[nm] = cmds.blendShape(target, base, n=nm, origin='world')[0]
        for nm in ('ORK_Body_BRUTE', 'ORK_Head_BRUTE', 'ORK_Eyes_BRUTE', 'ORK_Teeth_CLASSIC_BRUTE'):
            cmds.connectAttr(morph, bs[nm] + '.w[0]')
        rev = cmds.createNode('reverse', n='ORK_morph_reverse')
        cmds.connectAttr(morph, rev + '.inputX')
        cmds.connectAttr(rev + '.outputX', bs['ORK_Teeth_BRUTE_CLASSIC'] + '.w[0]')
        cond = cmds.createNode('condition', n='ORK_teeth_switch')
        cmds.connectAttr(morph, cond + '.firstTerm'); cmds.setAttr(cond + '.secondTerm', 0.5)
        cmds.setAttr(cond + '.operation', 4)   # Less Than
        cmds.setAttr(cond + '.colorIfTrue', 1, 0, 0, type='double3'); cmds.setAttr(cond + '.colorIfFalse', 0, 1, 0, type='double3')
        cmds.connectAttr(cond + '.outColorR', teeth_c + '.v'); cmds.connectAttr(cond + '.outColorG', teeth_b + '.v')

        # ---- 4. squelette et contrôleurs
        skel_root = RIG + '|RIG|SKELETON|root'
        joints = [skel_root] + (cmds.listRelatives(skel_root, ad=True, type='joint', f=True) or [])[::-1]
        joints.sort(key=lambda n: n.count('|'))
        jdisp = {}
        for j in joints:
            s = j.split('|')[-1]
            if s in D['brute']:
                jdisp[s] = om.MVector(D['brute'][s]) - om.MVector(D['classic'][s])
            else:
                jdisp[s] = om.MVector(0, 0, 0)
        jpos = [(j.split('|')[-1], wpos(j)) for j in joints]

        def pole_disp(n, mid):
            side, a, c = mid[-2:], IKCHAIN[mid[:-2]][0] + mid[-2:], IKCHAIN[mid[:-2]][1] + mid[-2:]
            f0 = chain_frame(*[om.MVector(D['classic'][x]) for x in (a, mid, c)])
            f1 = chain_frame(*[om.MVector(D['brute'][x]) for x in (a, mid, c)])
            v = wpos(n) - om.MVector(D['classic'][mid])
            p1 = om.MVector(D['brute'][mid]) + f1[0] * (v * f0[0]) + f1[1] * (v * f0[1]) + f1[2] * (v * f0[2])
            return p1 - wpos(n)

        def constraint_target(n):
            for c in set(cmds.listConnections([n + '.t' + x for x in XYZ], s=True, d=False, type='constraint') or []):
                if cmds.nodeType(c) in ('parentConstraint', 'pointConstraint'):
                    t = cmds.listConnections(c + '.target[0].targetParentMatrix', s=True, d=False, fnn=True)
                    if t: return t[0]
            return None

        def disp_of(n):
            s = n.split('|')[-1]
            if cmds.nodeType(n) == 'joint' and s in jdisp: return jdisp[s]
            if s in D['poles']: return pole_disp(n, D['poles'][s])
            t = constraint_target(n)
            if t: return disp_cached(t)
            if s.endswith('_ctrl'):   # un contrôleur suit son groupe (il n'est jamais déplacé lui-même)
                par = cmds.listRelatives(n, p=True, f=True)
                return disp_cached(par[0]) if par else om.MVector(0, 0, 0)
            p = wpos(n)
            best = min(jpos, key=lambda jp: (jp[1] - p).length())
            if (best[1] - p).length() > 0.05:
                log('  %s : aucun joint à sa place, suit %s (%.2f cm)' % (s, best[0], (best[1] - p).length()))
            return jdisp[best[0]]

        def delta_t(n, dsp, parent_dsp):
            pm = om.MMatrix(cmds.getAttr(n + '.parentMatrix[0]'))
            v = (dsp - parent_dsp) * pm.inverse()   # vecteur : la translation de la matrice n'intervient pas
            return v

        cache = {}

        def disp_cached(n):
            if n not in cache:
                cache[n] = disp_of(n) if n.startswith(RIG + '|RIG|') and cmds.nodeType(n) in ('joint', 'transform', 'ikHandle') else om.MVector(0, 0, 0)
            return cache[n]

        nodes = joints + [n for n in (cmds.listRelatives(RIG + '|RIG|CONTROLS', ad=True, f=True) or []) if cmds.nodeType(n) in ('transform', 'ikHandle')]
        nodes.sort(key=lambda n: n.count('|'))
        n_blend, warn = 0, []
        for n in nodes:
            par = cmds.listRelatives(n, p=True, f=True)
            pd = disp_cached(par[0]) if par else om.MVector(0, 0, 0)
            d = delta_t(n, disp_cached(n), pd)
            if d.length() < 1e-5:
                continue
            s = n.split('|')[-1]
            if s.endswith('_ctrl'):
                warn.append(s + ' (contrôleur)'); continue
            if not free_translate(n):
                if cmds.nodeType(n) != 'joint' and not constraint_target(n): warn.append(s + ' (translate déjà piloté)')
                continue
            tc = cmds.getAttr(n + '.t')[0]
            blend_translate(n, tc, [tc[i] + d[i] for i in range(3)], morph, s + '_morph')
            n_blend += 1
        log('squelette / contrôleurs : %d translates pilotés par le morph%s' % (n_blend, ('; à vérifier : ' + ', '.join(warn)) if warn else ''))

        # squelette de repos (bindPreMatrix) : mêmes matrices monde que le rig au repos, même morph
        rest_grp = cmds.ls(cmds.group(em=True, n='MORPH_REST', p=mg), long=True)[0]
        rest = {}
        for j in joints:
            s = j.split('|')[-1]
            par = cmds.listRelatives(j, p=True, f=True)[0]
            rp = rest.get(par, rest_grp)
            r = cmds.ls(cmds.createNode('joint', n='REST_' + s, p=rp), long=True)[0]
            cmds.xform(r, ws=True, m=list(wmat(j)))
            rest[j] = r
        for j in joints:
            r = rest[j]; s = j.split('|')[-1]
            par = cmds.listRelatives(j, p=True, f=True)[0]
            pd = jdisp.get(par.split('|')[-1], om.MVector(0, 0, 0)) if par in rest else om.MVector(0, 0, 0)
            pm = om.MMatrix(cmds.getAttr(r + '.parentMatrix[0]'))
            d = (jdisp[s] - pd) * pm.inverse()
            if d.length() > 1e-5:
                tc = cmds.getAttr(r + '.t')[0]
                blend_translate(r, tc, [tc[i] + d[i] for i in range(3)], morph, 'REST_' + s + '_morph')

        # ---- 5. skin
        jn = {j.split('|')[-1]: j for j in joints}
        infl = [jn[n] for n in D['influences']]
        sk_body = cmds.skinCluster(infl, body, tsb=True, n='ORK_Body_skin', bm=0, nw=1, omi=False)[0]
        sl = om.MSelectionList(); sl.add(sk_body)
        fn = oma.MFnSkinCluster(sl.getDependNode(0))
        order = [p.fullPathName() for p in fn.influenceObjects()]
        col = [order.index(cmds.ls(j, long=True)[0]) for j in infl]
        nv = len(D['weights'])
        W = om.MDoubleArray(nv * len(order), 0.0)
        for v, row in enumerate(D['weights']):
            for k, w in row:
                W[v * len(order) + col[k]] = w
        comp = om.MFnSingleIndexedComponent(); obj = comp.create(om.MFn.kMeshVertComponent); comp.addElements(list(range(nv)))
        cmds.setAttr(sk_body + '.normalizeWeights', 0)
        fn.setWeights(dag(shape_of(body)), obj, om.MIntArray(list(range(len(order)))), W, False)
        cmds.setAttr(sk_body + '.normalizeWeights', 1)
        skins = [sk_body]
        for m in (head, eyes, teeth_c, teeth_b):
            skins.append(cmds.skinCluster(jn['head'], m, tsb=True, n=m.split('|')[-1] + '_skin', bm=0, nw=1)[0])
        for sk in skins:
            for i in cmds.getAttr(sk + '.matrix', multiIndices=True) or []:
                src = cmds.listConnections('%s.matrix[%d]' % (sk, i), s=True, d=False, fnn=True)
                if src:
                    cmds.connectAttr(rest[src[0]] + '.worldInverseMatrix[0]', '%s.bindPreMatrix[%d]' % (sk, i), f=True)
        log('skin : corps %d influences (poids du rig V5), tête / yeux / dents sur head ; bindPreMatrix sur MORPH_REST' % len(infl))

        for p, v in saved.items():
            cmds.setAttr(p, v)
        cmds.select(ctrl)
        log('terminé : %s.%s (0 = CLASSIC, 1 = BRUTE)' % (ctrl.split('|')[-1], ATTR))
        return dict(ctrl=ctrl, blends=n_blend, warnings=warn)
    finally:
        cmds.undoInfo(closeChunk=True)


# ---------------------------------------------------------------- vérification
def check(data_path=None, ctrl='main_ctrl'):
    """Mesures (cm) : 0 = parfait. Remet le morph à 0 et la pose à zéro à la fin."""
    morph = cmds.ls(ctrl, long=True)[0] + '.' + ATTR
    D = json.load(open(data_path)) if data_path else None
    res = {}

    def gap(a, b, t=None):
        pa = world_points(a)
        if t is not None:
            pb, pc = world_points(b[0]), world_points(b[1])
            return max((pa[i] - (pb[i] + (pc[i] - pb[i]) * t)).length() for i in range(len(pa)))
        pb = world_points(b)
        return max((pa[i] - pb[i]).length() for i in range(len(pa))) if len(pa) == len(pb) else -1

    cmds.setAttr(morph, 0)
    res['classic'] = {a: round(gap(a, b), 4) for a, b in (('ORK_Body', SRC['body']), ('ORK_Head', SRC['head']))}
    cmds.setAttr(morph, 0.5)
    res['half_body'] = round(gap('ORK_Body', (SRC['body'], SRC['bbody']), 0.5), 4)
    res['teeth_vis_at_half'] = [cmds.getAttr('ORK_Teeth_CLASSIC.v'), cmds.getAttr('ORK_Teeth_BRUTE.v')]
    cmds.setAttr(morph, 1)
    res['brute'] = {a: round(gap(a, b), 4) for a, b in (('ORK_Body', SRC['bbody']), ('ORK_Head', SRC['bhead']),
                                                     ('ORK_Eyes', SRC['beyes']), ('ORK_Teeth_BRUTE', SRC['bteeth']))}
    if D:
        res['joints_brute'] = round(max((wpos(j) - om.MVector(D['brute'][j])).length() for j in D['brute'] if cmds.objExists(j)), 4)
    # en pose, à BRUTE : les sommets 100 % sur un os gardent leur distance à cet os (pivots BRUTE corrects)
    sk = 'ORK_Body_skin'
    fn = oma.MFnSkinCluster(_dep(sk))
    infl = [p.fullPathName() for p in fn.influenceObjects()]
    comp = om.MFnSingleIndexedComponent(); obj = comp.create(om.MFn.kMeshVertComponent); comp.setCompleteData(len(world_points('ORK_Body')))
    W, ni = fn.getWeights(dag(shape_of('ORK_Body')), obj)
    rigid = {}
    for jn in ('index_02_l', 'index_03_l', 'lowerarm_l', 'hand_l', 'calf_l', 'head'):
        full = cmds.ls(jn, long=True)[0]
        if full not in infl: continue
        k = infl.index(full)
        rigid[jn] = [i for i in range(len(W) // ni) if W[i * ni + k] > 0.999][:40]
    pts0 = world_points('ORK_Body'); jp0 = {j: wpos(j) for j in rigid}
    posed = []
    for plug, v in (('index_01_l_ctrl.rz', 35), ('index_02_l_ctrl.rz', 25), ('hand_ik_l_ctrl.ty', -1.5),
                    ('hand_ik_l_ctrl.rx', 20), ('foot_ik_l_ctrl.tz', 2.0), ('head_ctrl.ry', 25)):
        try:
            cmds.setAttr(plug, v); posed.append(plug)
        except Exception as e:
            log('  pose %s impossible : %s' % (plug, e))
    pts1 = world_points('ORK_Body')
    res['pose_moved_max'] = round(max((pts1[i] - pts0[i]).length() for i in range(len(pts0))), 3)
    res['pose_rigid_err'] = {j: round(max([abs((om.MVector(pts1[i]) - wpos(j)).length() - (om.MVector(pts0[i]) - jp0[j]).length())
                                           for i in ids] or [0]), 4)
                             for j, ids in rigid.items()}
    for plug in posed:
        cmds.setAttr(plug, 0)
    cmds.setAttr(morph, 0)
    res['back_to_classic'] = round(gap('ORK_Body', SRC['body']), 4)
    log('vérification : ' + json.dumps(res))
    return res


def _dep(name):
    sl = om.MSelectionList(); sl.add(name); return sl.getDependNode(0)
