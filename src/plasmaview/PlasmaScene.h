// La scène du viewport natif du Plasma Builder : ce que la page envoie (maillages, matériaux, textures, objets,
// caméra, réglages de l'espace Lighting) et ce que le viewport ajoute de lui-même (sol, cyclo, LookDev balls, fond).
#pragma once
#include "app/Json.h"
#include "vp3d/Renderer.h"
#include "vp3d/Scene.h"
#include <map>
#include <memory>
#include <string>
#include <unordered_map>
#include <vector>

namespace plasma {

// Réglages de l'espace Lighting (et du rendu). Couleurs en sRGB 0..1, comme les sélecteurs de la page.
struct ViewSettings {
    std::string quality = "rt";          // rt temps réel | hq temps réel + ray tracing | pt path tracing
    float ev = 0.0f;                     // exposition (stops)
    int tonemapper = 0;                  // 0 ACES, 1 AgX, 2 AgX Punchy, 3 Standard
    float vignette = 0.12f;
    float envIntensity = 1.0f;
    float envRotation = 0.0f;            // radians
    bool envSun = true;                  // le soleil de l'HDRI devient une lumière ombrée (temps réel)
    std::string background = "solid";   // solid couleur unie | gradient dégradé | hdri l'image
    vp3d::float3 bgColor{0.106f, 0.114f, 0.129f};
    vp3d::float3 bgColor2{0.035f, 0.038f, 0.043f};   // bas du dégradé
    std::string ground = "none";         // none | floor sol | cyclo fond studio courbe
    vp3d::float3 groundColor{0.42f, 0.42f, 0.42f};
    float groundRoughness = 0.7f;
    bool lookdevBalls = false;
    std::string ballsSide = "right";
    float ballsScale = 1.0f;
    bool ao = true;
    float aoRadius = 0.05f;              // en hauteurs de figurine
    int samples = 1024;                  // path tracing
    int bounces = 6;
    bool denoise = true;
    int wireframe = 0;                   // 0 non, 1 filaire seul, 2 filaire par-dessus
};

class PlasmaScene {
public:
    PlasmaScene();

    // Applique un message de la page ; renvoie une erreur (vide si tout va bien).
    std::string apply(const app::Json& head, const std::vector<uint8_t>& data, const std::shared_ptr<vp3d::Texture>& tex,
                      vp3d::Renderer& r);
    void setEnvironment(std::shared_ptr<vp3d::EnvImage> env);
    float suggestedRotation() const { return m_suggestedRotation; }

    // Avant chaque image : objets reconstruits si besoin, réglages du moteur, BLAS refaits après une pose.
    void prepareFrame(vp3d::Renderer& r, uint32_t w, uint32_t h);
    const vp3d::Scene& scene() const { return m_scene; }
    const vp3d::RenderSettings& renderSettings() const { return m_rs; }
    int selectedObject() const { return m_selected; }
    bool progressive() const { return m_settings.quality == "pt"; }
    int settleFrames() const { return m_settings.quality == "hq" ? 90 : (m_settings.quality == "pt" ? 1 : 3); }

    const ViewSettings& settings() const { return m_settings; }
    void setSettings(const ViewSettings& s);
    void buildTestScene();

private:
    struct JsObject {
        std::string mesh, material;
        vp3d::float3 p{0, 0, 0}, s{1, 1, 1};
        vp3d::float4 q{0, 0, 0, 1};
        bool visible = true, ghost = false;
    };
    void readSettings(const app::Json& j);
    void syncRenderSettings();
    void syncEnvironment();
    void rebuildObjects();
    void rebuildCyclo();
    std::string addMesh(const app::Json& h, const std::vector<uint8_t>& d);
    std::string updateVertices(const app::Json& h, const std::vector<uint8_t>& d, vp3d::Renderer& r);
    void dropMesh(const std::string& id);
    void reset();

    vp3d::Scene m_scene;
    vp3d::RenderSettings m_rs;
    ViewSettings m_settings;
    std::shared_ptr<const vp3d::EnvImage> m_env;
    float m_suggestedRotation = 0.0f;

    std::unordered_map<std::string, int> m_meshIndex, m_matIndex, m_texIndex;
    std::vector<std::pair<std::string, JsObject>> m_objects;
    std::vector<std::string> m_selection;
    std::vector<int> m_extraSel;
    int m_selected = -1;
    bool m_objectsDirty = true;
    // repère de la figurine (envoyé par la page) : sol, cyclo et LookDev balls se placent dessus
    vp3d::float3 m_bmin{-1, 0, -1}, m_bmax{1, 2, 1};
    float m_floorY = 0.0f;
    float m_cycloH = 0.0f;               // hauteur de figurine pour laquelle le cyclo a été construit
    double m_poseAt = 0.0;               // dernière pose reçue (BLAS à refaire une fois la pose posée)
    bool m_poseDirty = false;
    uint32_t m_uploaded = 0;             // geometryVersion donnée au moteur à la dernière image
    int m_meshDisc = -1, m_meshCyclo = -1, m_meshBall = -1;
    int m_matGround = -1, m_matGrey = -1, m_matChrome = -1, m_matDefault = -1;
    int m_extraCount = 0;                // objets ajoutés par le viewport, avant ceux de la page
};

// Monde du viewport = monde de la page x kWorldScale (le moteur est réglé pour des scènes de l'ordre de 10 à 100 unités).
constexpr float kWorldScale = 10.0f;

} // namespace plasma
