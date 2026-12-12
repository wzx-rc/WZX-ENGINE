"""Inventaire d'une scène Maya du rig Ork (lecture seule), pour préparer la mise à jour du rig et le morph CLASSIC/BRUTE.

    mayapy inspect_scene.py "<scene.mb>" "<sortie.json>"

N'enregistre jamais la scène. Termine par os._exit (mayapy 2027 plante à la fermeture sinon).
Écrit : hiérarchie DAG (sans les données de mesh), meshes (sommets, faces, deformers), joints (matrices monde,
translate, jointOrient, rotate), skinClusters (géométrie, influences, poids complets si < 20000 sommets),
contraintes, ikHandles, blendShapes, attributs utilisateurs des contrôleurs, références.
"""
import json, os, sys, time, traceback


def main(scene, out):
    import maya.standalone
    maya.standalone.initialize(name='python')
    import maya.cmds as cmds
    t0 = time.time()
    cmds.file(scene, open=True, force=True, ignoreVersion=True, loadReferenceDepth='all')
    res = dict(scene=scene, load_s=round(time.time() - t0, 1), nodes=[], meshes={}, joints={}, skins={}, constraints=[],
               ik=[], blendShapes=[], ctrls={}, refs=cmds.file(q=True, reference=True) or [])

    for n in cmds.ls(dag=True, long=True) or []:
        typ = cmds.nodeType(n)
        if typ in ('camera',):
            continue
        res['nodes'].append([n, typ])

    for shp in cmds.ls(type='mesh', long=True) or []:
        io = cmds.getAttr(shp + '.intermediateObject')
        info = dict(io=io, v=cmds.polyEvaluate(shp, v=True), f=cmds.polyEvaluate(shp, f=True), parent=cmds.listRelatives(shp, p=True, f=True)[0])
        hist = cmds.listHistory(shp, pruneDagObjects=True, interestLevel=1) or []
        info['deformers'] = [[h, cmds.nodeType(h)] for h in hist if cmds.nodeType(h) in ('skinCluster', 'blendShape', 'wrap', 'cluster', 'ffd', 'deltaMush', 'tweak', 'proximityWrap')]
        bb = cmds.exactWorldBoundingBox(info['parent']) if not io else None
        info['bbox'] = [round(x, 3) for x in bb] if bb else None
        res['meshes'][shp] = info

    for j in cmds.ls(type='joint', long=True) or []:
        res['joints'][j] = dict(
            world=[round(x, 6) for x in cmds.xform(j, q=True, ws=True, m=True)],
            t=[round(x, 6) for x in cmds.getAttr(j + '.t')[0]], r=[round(x, 6) for x in cmds.getAttr(j + '.r')[0]],
            jo=[round(x, 6) for x in cmds.getAttr(j + '.jo')[0]], s=[round(x, 6) for x in cmds.getAttr(j + '.s')[0]],
            inputs={a: cmds.listConnections(j + '.' + a, s=True, d=False, p=True) for a in ('tx', 'ty', 'tz', 'rx', 'ry', 'rz', 't', 'r') if cmds.listConnections(j + '.' + a, s=True, d=False)})

    for sk in cmds.ls(type='skinCluster') or []:
        geo = cmds.skinCluster(sk, q=True, geometry=True) or []
        infl = cmds.skinCluster(sk, q=True, influence=True) or []
        d = dict(geometry=geo, influences=infl, maxInfl=cmds.getAttr(sk + '.maxInfluences'))
        if geo:
            nv = cmds.polyEvaluate(geo[0], v=True)
            d['nverts'] = nv
            if nv < 20000:
                W = []
                for i in range(nv):
                    W.append([round(x, 5) for x in cmds.skinPercent(sk, '%s.vtx[%d]' % (geo[0], i), q=True, value=True)])
                d['weights'] = W
        res['skins'][sk] = d

    for typ in ('parentConstraint', 'pointConstraint', 'orientConstraint', 'scaleConstraint', 'aimConstraint', 'poleVectorConstraint'):
        for c in cmds.ls(type=typ) or []:
            try:
                tl = cmds.listConnections(c + '.target', s=True, d=False) or []
            except Exception:
                tl = []
            drv = sorted(set(cmds.listConnections(c, s=False, d=True, type='transform') or []))
            res['constraints'].append(dict(name=c, type=typ, targets=sorted(set(tl) - {c}), driven=drv,
                                           parent=cmds.listRelatives(c, p=True)))

    for h in cmds.ls(type='ikHandle') or []:
        res['ik'].append(dict(name=h, start=cmds.ikHandle(h, q=True, startJoint=True), end=cmds.ikHandle(h, q=True, endEffector=True),
                              solver=cmds.ikHandle(h, q=True, solver=True), joints=cmds.ikHandle(h, q=True, jointList=True),
                              parent=cmds.listRelatives(h, p=True), pv=cmds.listConnections(h + '.poleVector', s=True, d=False)))

    for b in cmds.ls(type='blendShape') or []:
        res['blendShapes'].append(dict(name=b, geometry=cmds.blendShape(b, q=True, geometry=True), targets=cmds.blendShape(b, q=True, target=True), weights=cmds.blendShape(b, q=True, weight=True)))

    for c in cmds.ls('*_ctrl', '*_grp', type='transform', long=True) or []:
        ua = cmds.listAttr(c, userDefined=True) or []
        res['ctrls'][c] = dict(world=[round(x, 6) for x in cmds.xform(c, q=True, ws=True, m=True)],
                               t=[round(x, 6) for x in cmds.getAttr(c + '.t')[0]], r=[round(x, 6) for x in cmds.getAttr(c + '.r')[0]],
                               user={a: str(cmds.getAttr(c + '.' + a)) for a in ua if cmds.getAttr(c + '.' + a, type=True) not in ('message', 'TdataCompound')},
                               inputs=sorted(set(cmds.listConnections(c, s=True, d=False) or [])))

    # autres nœuds utiles : expressions, nœuds utilitaires du rig
    res['dg'] = {t: cmds.ls(type=t) or [] for t in ('expression', 'multiplyDivide', 'plusMinusAverage', 'blendColors', 'pairBlend', 'condition', 'reverse', 'decomposeMatrix', 'multMatrix', 'animCurveUL', 'animCurveUA', 'animCurveUU')}
    with open(out, 'w') as f:
        json.dump(res, f, indent=1)
    print('PLASMA_RESULT ' + json.dumps(dict(ok=True, out=out, load_s=res['load_s'], nodes=len(res['nodes']), joints=len(res['joints']), skins=list(res['skins']))))


if __name__ == '__main__':
    try:
        main(sys.argv[1], sys.argv[2])
    except Exception:
        traceback.print_exc()
        print('PLASMA_RESULT ' + json.dumps(dict(ok=False, error=traceback.format_exc()[-1500:])))
    sys.stdout.flush(); sys.stderr.flush()
    os._exit(0)
