"""Peaux de l'ork pour le Builder : une par dossier de ORK BODY/10_PLASMA_BUILDER/TEXTURES.

    python3 skins.py "<...>/10_PLASMA_BUILDER/TEXTURES" web/plasma-builder/assets/ork/skins

Pour chaque peau (SKINS ci-dessous, même liste que js/riglab/model.js) : le PNG du corps (nom contenant BODY) et celui de
la tête (HEAD) deviennent <id>/body.jpg et <id>/head.jpg (4k, JPEG 90) ; <id>/swatch.jpg est un portrait rond du visage
(pris dans la texture de la tête) pour le choix de peau. Un dossier sans PNG est sauté (la peau garde ses fichiers).
"""
import os, sys
from PIL import Image, ImageDraw
Image.MAX_IMAGE_PIXELS = None
SKINS = [('green', 'GREEN CLASSIC'), ('bluetek', 'BLUE TEK'), ('beige', 'BEIGE SKIN')]
FACE = (0.33, 0.21, 0.67, 0.55)   # visage dans la texture de la tête (fractions u0, v0, u1, v1)


def pick(folder, key):
    c = sorted(f for f in os.listdir(folder) if f.lower().endswith('.png') and key in f.upper())
    return os.path.join(folder, c[0]) if c else None


def main(src, out):
    for sid, folder in SKINS:
        d = os.path.join(src, folder)
        body, head = (pick(d, 'BODY'), pick(d, 'HEAD')) if os.path.isdir(d) else (None, None)
        if not body or not head:
            print('%-8s : pas de PNG BODY / HEAD dans %s, sauté' % (sid, d)); continue
        o = os.path.join(out, sid); os.makedirs(o, exist_ok=True)
        for f, name in ((body, 'body.jpg'), (head, 'head.jpg')):
            im = Image.open(f).convert('RGB')
            if im.width > 4096: im = im.resize((4096, 4096), Image.LANCZOS)
            im.save(os.path.join(o, name), quality=90, subsampling=0, optimize=True)
        im = Image.open(head).convert('RGB'); w, h = im.size
        face = im.crop((int(FACE[0] * w), int(FACE[1] * h), int(FACE[2] * w), int(FACE[3] * h))).resize((160, 160), Image.LANCZOS)
        face.save(os.path.join(o, 'swatch.jpg'), quality=88)
        print('%-8s : %s + %s' % (sid, os.path.basename(body), os.path.basename(head)))


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
