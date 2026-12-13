"""OrkMorph : morphologie CLASSIC <-> BRUTE de l'ork (blendShape + os + contrôleurs sur un seul slider).

    import OrkMorph; OrkMorph.show()          # fenêtre avec le slider
    OrkMorph.build_rig.build(OrkMorph.DATA)   # construit le système dans la scène ouverte (ORK BODY.mb)
"""
import os
DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'morph_data.json')


def show():
    from . import ui
    return ui.show()
