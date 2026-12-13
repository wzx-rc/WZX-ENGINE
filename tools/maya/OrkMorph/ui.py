"""Petite fenêtre OrkMorph : slider CLASSIC <-> BRUTE sur main_ctrl.morphBrute."""
import os
import maya.cmds as cmds
from . import build_rig

WIN = 'OrkMorphUI'
DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'morph_data.json')
ICON = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'shelf_morph.png').replace('\\', '/')
ANN = 'Ork Morph : slider CLASSIC <-> BRUTE (blendShapes + os + controleurs)'


def morph_plug():
    for n in cmds.ls('*.' + build_rig.ATTR, long=True) or []:
        return n
    return None


def _set(v):
    p = morph_plug()
    if p:
        cmds.setAttr(p, v)


def _key():
    p = morph_plug()
    if p:
        n, a = p.rsplit('.', 1)
        cmds.setKeyframe(n, at=a)


def _select_ctrl():
    p = morph_plug()
    if p:
        cmds.select(p.rsplit('.', 1)[0])


def _build(*_):
    try:
        build_rig.build(DATA)
    except Exception as e:
        cmds.confirmDialog(t='OrkMorph', m=str(e), b=['OK'])
    show()


def _check(*_):
    r = build_rig.check(DATA)
    lines = ['CLASSIC : corps %.3f / tête %.3f cm' % (r['classic']['ORK_Body'], r['classic']['ORK_Head']),
             'BRUTE : ' + ', '.join('%s %.3f' % (k.replace('ORK_', ''), v) for k, v in r['brute'].items()) + ' cm',
             'Os à BRUTE : %.3f cm' % r.get('joints_brute', 0),
             'Pose (pivots BRUTE) : %.3f cm max' % max(list(r['pose_rigid_err'].values()) or [0])]
    cmds.confirmDialog(t='OrkMorph : vérification (0 = parfait)', m='\n'.join(lines), b=['OK'])


def show():
    if cmds.window(WIN, exists=True):
        cmds.deleteUI(WIN)
    cmds.window(WIN, t='Ork Morph : CLASSIC <-> BRUTE', s=False, rtf=True)
    cmds.columnLayout(adj=True, rs=6, co=('both', 8))
    cmds.separator(h=4, st='none')
    p = morph_plug()
    if p:
        cmds.text(l='0 = CLASSIC     1 = BRUTE   (mesh, os et contrôleurs)', al='left')
        cmds.attrFieldSliderGrp(at=p, l='Morph', min=0, max=1, pre=3, cw3=(50, 60, 260), adj=3)
        cmds.rowLayout(nc=5, cw5=(74, 74, 74, 74, 74))
        cmds.button(l='CLASSIC', c=lambda *_: _set(0))
        cmds.button(l='25 %', c=lambda *_: _set(0.25))
        cmds.button(l='50 %', c=lambda *_: _set(0.5))
        cmds.button(l='75 %', c=lambda *_: _set(0.75))
        cmds.button(l='BRUTE', c=lambda *_: _set(1))
        cmds.setParent('..')
        cmds.rowLayout(nc=3, cw3=(124, 124, 124))
        cmds.button(l='Clé', ann='Pose une clé sur le morph', c=lambda *_: _key())
        cmds.button(l='Sélectionner', ann='Sélectionne le contrôleur qui porte le morph', c=lambda *_: _select_ctrl())
        cmds.button(l='Vérifier', ann='Mesure les écarts CLASSIC / BRUTE et en pose', c=_check)
        cmds.setParent('..')
    else:
        cmds.text(l='Le système de morph n\'est pas encore dans cette scène.', al='left')
        cmds.text(l='Ouvre ORK BODY.mb (rig ORK_BODY_V5 + ORK_BASE_BaseMesh + BRUTE_BASEMESH).', al='left')
        cmds.button(l='Construire le morph CLASSIC <-> BRUTE', h=30, c=_build)
    cmds.separator(h=4, st='none')
    cmds.showWindow(WIN)
    return WIN


def install_shelf(shelf='PlasmaOrks'):
    """Bouton « OrkMorph » sur l'étagère PlasmaOrks (créée si absente), puis sauvegarde de CETTE étagère
    dans prefs/shelves pour qu'elle revienne au prochain lancement de Maya. Ne touche à aucun autre bouton."""
    import maya.mel as mel
    top = mel.eval('$t = $gShelfTopLevel')
    if not cmds.shelfLayout(shelf, exists=True):
        mel.eval('addNewShelfTab "%s"' % shelf)
    icon = ICON if os.path.isfile(ICON) else 'blendShape.png'
    b = None
    for c in cmds.shelfLayout(shelf, q=True, ca=True) or []:
        if cmds.objectTypeUI(c) == 'shelfButton' and cmds.shelfButton(c, q=True, l=True) == 'OrkMorph':
            b = c
            cmds.shelfButton(b, e=True, i=icon, i1=icon, iol='', st='iconOnly')
    if b is None:
        b = cmds.shelfButton(p=top + '|' + shelf, l='OrkMorph', i=icon, i1=icon, st='iconOnly', ann=ANN,
                             c='import OrkMorph; OrkMorph.show()', stp='python')
    try:
        path = os.path.join(cmds.internalVar(ush=True), 'shelf_' + shelf)
        mel.eval('saveShelf "%s" "%s"' % (shelf, path.replace('\\', '/')))
    except Exception as e:
        cmds.warning('OrkMorph : étagère non sauvegardée (%s)' % e)
    return b
