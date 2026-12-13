"""Test hors interface (mayapy) : ouvre la scène, construit OrkMorph, vérifie, exporte le rig seul dans un nouveau fichier.

    set MAYA_SKIP_USERSETUP_PY=1
    mayapy test_build.py "<ORK BODY.mb>" "<sortie .mb>"

Ne sauve jamais la scène d'origine. Dernière ligne : PLASMA_RESULT {...}
"""
import os, sys, json, time, traceback
here = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(here))
res = {'ok': False}
try:
    import maya.standalone
    maya.standalone.initialize(name='python')
    import maya.cmds as cmds
    from OrkMorph import build_rig, DATA
    scene, out = sys.argv[1], sys.argv[2]
    t0 = time.time()
    cmds.file(scene, o=True, f=True, iv=True)
    res['open_s'] = round(time.time() - t0, 1)
    t0 = time.time()
    b = build_rig.build(DATA)
    res['build_s'] = round(time.time() - t0, 1)
    res['blends'], res['warnings'] = b['blends'], b['warnings']
    res['check'] = build_rig.check(DATA)
    cmds.select(['|ORK_BODY_V5', '|ORK_BASE_BaseMesh', '|BRUTE_BASEMESH'], r=True, ne=True)
    if not os.path.isdir(os.path.dirname(out)):
        os.makedirs(os.path.dirname(out))
    cmds.file(out, es=True, f=True, type='mayaBinary' if out.lower().endswith('.mb') else 'mayaAscii',
              ch=True, chn=True, con=True, exp=True, sh=True)
    res['export'] = out
    res['export_mb'] = round(os.path.getsize(out) / 1e6, 1)
    res['ok'] = True
except Exception:
    res['error'] = traceback.format_exc()
print('PLASMA_RESULT ' + json.dumps(res))
sys.stdout.flush()
os._exit(0)
