#include "PlasmaScene.h"
#include "vp3d/MeshGen.h"
#include <windows.h>
#include <algorithm>
#include <cmath>
#include <cstring>

using namespace vp3d;
using app::Json;

namespace plasma {

namespace {

double nowSeconds() {
    LARGE_INTEGER c, f;
    QueryPerformanceCounter(&c);
    QueryPerformanceFrequency(&f);
    return (double)c.QuadPart / (double)f.QuadPart;
}

float3 f3(const Json& j, float3 def) {
    if (j.type != Json::Array || j.a.size() < 3) return def;
    return float3((float)j[0].num(def.x), (float)j[1].num(def.y), (float)j[2].num(def.z));
}
float num(const Json& j, float def) { return j.type == Json::Number ? (float)j.n : def; }
bool flag(const Json& j, bool def) { return j.type == Json::Bool ? j.b : def; }
std::string str(const Json& j, const std::string& def) { return j.type == Json::String ? j.s : def; }

// ---------------------------------------------------------------- courbes de rendu (ToneCurves.hlsli), à l'envers
// Le fond uni doit s'afficher exactement de la couleur choisie : on cherche la radiance qui, après l'exposition et la
// transformée de vue du moteur, redonne cette couleur.
void mul3(const float M[9], const float v[3], float o[3]) {   // M (lignes) x v
    for (int i = 0; i < 3; ++i) o[i] = M[i * 3] * v[0] + M[i * 3 + 1] * v[1] + M[i * 3 + 2] * v[2];
}
void mulRow(const float v[3], const float M[9], float o[3]) {  // v (ligne) x M
    for (int j = 0; j < 3; ++j) o[j] = v[0] * M[j] + v[1] * M[3 + j] + v[2] * M[6 + j];
}
float sat(float x) { return std::min(1.0f, std::max(0.0f, x)); }

void aces(const float in[3], float out[3]) {
    static const float inM[9] = {0.59719f, 0.35458f, 0.04823f, 0.07600f, 0.90834f, 0.01566f, 0.02840f, 0.13383f, 0.83777f};
    static const float outM[9] = {1.60475f, -0.53108f, -0.07367f, -0.10208f, 1.10813f, -0.00605f, -0.00327f, -0.07276f, 1.07602f};
    float x[3], r[3];
    mul3(inM, in, x);
    for (int i = 0; i < 3; ++i) {
        float a = x[i] * (x[i] + 0.0245786f) - 0.000090537f;
        float b = x[i] * (0.983729f * x[i] + 0.4329510f) + 0.238081f;
        r[i] = a / b;
    }
    mul3(outM, r, out);
    for (int i = 0; i < 3; ++i) out[i] = sat(out[i]);
}

void agx(const float in[3], bool punchy, float out[3]) {
    static const float agxIn[9] = {0.842479062253094f, 0.0423282422610123f, 0.0423756549057051f,
                                   0.0784335999999992f, 0.878468636469772f, 0.0784336f,
                                   0.0792237451477643f, 0.0791661274605434f, 0.879142973793104f};
    static const float agxOut[9] = {1.19687900512017f, -0.0528968517574562f, -0.0529716355144438f,
                                    -0.0980208811401368f, 1.15190312990417f, -0.0980434501171241f,
                                    -0.0990297440797205f, -0.0989611768448433f, 1.15107367264116f};
    const float minEv = -12.47393f, maxEv = 4.026069f;
    float v0[3] = {std::max(in[0], 1e-10f), std::max(in[1], 1e-10f), std::max(in[2], 1e-10f)}, v[3];
    mulRow(v0, agxIn, v);
    for (int i = 0; i < 3; ++i) {
        float l = std::min(maxEv, std::max(minEv, std::log2(std::max(v[i], 1e-30f))));
        float x = (l - minEv) / (maxEv - minEv);
        float x2 = x * x, x4 = x2 * x2;
        v[i] = 15.5f * x4 * x2 - 40.14f * x4 * x + 31.96f * x4 - 6.868f * x2 * x + 0.4298f * x2 + 0.1191f * x - 0.00232f;
    }
    if (punchy) {
        float luma = 0.2126f * v[0] + 0.7152f * v[1] + 0.0722f * v[2];
        for (int i = 0; i < 3; ++i) v[i] = luma + 1.4f * (std::pow(std::max(v[i], 0.0f), 1.35f) - luma);
    }
    mulRow(v, agxOut, out);
    for (int i = 0; i < 3; ++i) out[i] = sat(std::pow(std::max(out[i], 0.0f), 2.2f));
}

void tone(const float x[3], int tm, float out[3]) {
    if (tm == 1 || tm == 2) agx(x, tm == 2, out);
    else if (tm == 3) for (int i = 0; i < 3; ++i) out[i] = sat(x[i]);
    else aces(x, out);
}

float srgbToLinear(float c) {
    c = sat(c);
    return c <= 0.04045f ? c / 12.92f : std::pow((c + 0.055f) / 1.055f, 2.4f);
}

// Couleur sRGB voulue à l'écran -> radiance du fond (avant exposition et transformée).
float3 inverseTone(float3 srgb, int tm, float exposure) {
    float t[3] = {srgbToLinear(srgb.x), srgbToLinear(srgb.y), srgbToLinear(srgb.z)};
    for (float& c : t) c = std::min(0.97f, std::max(0.0004f, c));
    if (tm == 3) return float3(t[0], t[1], t[2]) / std::max(exposure, 1e-6f);
    float x[3] = {t[0], t[1], t[2]};
    for (int it = 0; it < 60; ++it) {
        float f[3];
        tone(x, tm, f);
        for (int i = 0; i < 3; ++i) f[i] -= t[i];
        if (std::max(std::fabs(f[0]), std::max(std::fabs(f[1]), std::fabs(f[2]))) < 2e-6f) break;
        float J[3][3];
        for (int k = 0; k < 3; ++k) {
            float xp[3] = {x[0], x[1], x[2]}, fp[3];
            const float hk = std::max(1e-5f, x[k] * 1e-3f);
            xp[k] += hk;
            tone(xp, tm, fp);
            for (int i = 0; i < 3; ++i) J[i][k] = (fp[i] - t[i] - f[i]) / hk;
        }
        const float det = J[0][0] * (J[1][1] * J[2][2] - J[1][2] * J[2][1]) - J[0][1] * (J[1][0] * J[2][2] - J[1][2] * J[2][0]) +
                          J[0][2] * (J[1][0] * J[2][1] - J[1][1] * J[2][0]);
        if (std::fabs(det) < 1e-20f) break;
        float dx[3];
        for (int k = 0; k < 3; ++k) {   // règle de Cramer : J dx = -f
            float M[3][3];
            std::memcpy(M, J, sizeof M);
            for (int i = 0; i < 3; ++i) M[i][k] = -f[i];
            dx[k] = (M[0][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1]) - M[0][1] * (M[1][0] * M[2][2] - M[1][2] * M[2][0]) +
                     M[0][2] * (M[1][0] * M[2][1] - M[1][1] * M[2][0])) / det;
        }
        for (int k = 0; k < 3; ++k) x[k] = std::max(1e-7f, x[k] + std::max(-x[k] * 0.9f, std::min(dx[k], 4.0f * x[k] + 0.05f)));
    }
    return float3(x[0], x[1], x[2]) / std::max(exposure, 1e-6f);
}

float3 lerp3(float3 a, float3 b, float t) { return a + (b - a) * t; }
float3 linear(float3 srgb) { return float3(srgbToLinear(srgb.x), srgbToLinear(srgb.y), srgbToLinear(srgb.z)); }

// Fond studio courbe (cyclo) : sol devant la figurine, quart de cercle puis mur derrière. Très large en x (au-delà de
// 150 unités le moteur ne le compte pas dans la boîte de la scène : la carte d'ombre reste serrée sur la figurine).
MeshData makeCyclo(float h) {
    const float W = 400.0f, F = 4.0f * h, B = 2.2f * h, r = 1.3f * h, H = 6.0f * h;
    struct P { float z, y, nz, ny; };
    std::vector<P> prof;
    prof.push_back({F, 0, 0, 1});
    const int N = 28;
    for (int k = 0; k <= N; ++k) {
        const float a = 0.5f * kPi * k / N;
        prof.push_back({-B + r - r * std::sin(a), r - r * std::cos(a), std::sin(a), std::cos(a)});
    }
    prof.push_back({-B, H, 1, 0});
    MeshData m;
    for (const P& p : prof) {
        m.vertices.push_back({float3(-W * 0.5f, p.y, p.z), float3(0, p.ny, p.nz), float2(0, 0)});
        m.vertices.push_back({float3(W * 0.5f, p.y, p.z), float3(0, p.ny, p.nz), float2(1, 0)});
    }
    for (uint32_t i = 0; i + 1 < (uint32_t)prof.size(); ++i) {
        const uint32_t a = i * 2, b = a + 1, c = a + 3, d = a + 2;   // de l'avant vers le fond : normale vers la figurine
        m.addTri(a, b, c);
        m.addTri(a, c, d);
    }
    return m;
}

void smoothNormals(MeshData& m) {
    for (Vertex& v : m.vertices) v.nrm = float3(0, 0, 0);
    for (size_t i = 0; i + 2 < m.indices.size(); i += 3) {
        Vertex &a = m.vertices[m.indices[i]], &b = m.vertices[m.indices[i + 1]], &c = m.vertices[m.indices[i + 2]];
        const float3 n = cross(b.pos - a.pos, c.pos - a.pos);   // pondérée par l'aire
        a.nrm = a.nrm + n; b.nrm = b.nrm + n; c.nrm = c.nrm + n;
    }
    for (Vertex& v : m.vertices) v.nrm = length(v.nrm) > 1e-20f ? normalize(v.nrm) : float3(0, 1, 0);
}

} // namespace

PlasmaScene::PlasmaScene() {
    m_scene.name = "Plasma Builder";
    m_scene.unitsPerMeter = 10.0f;
    PrimitiveParams disc;
    disc.type = PRIM_DISK;
    disc.radius = 500.0f;
    disc.segments = 192;
    disc.subdiv = 6;
    m_meshDisc = m_scene.addMesh("_disc", makePrimitive(disc));
    m_meshCyclo = m_scene.addMesh("_cyclo", makeCyclo(20.0f));
    m_cycloH = 20.0f;
    m_meshBall = m_scene.addMesh("_ball", makeSphere(1.0f, 128, 64));

    Material g;
    g.name = "Ground";
    m_matGround = m_scene.addMaterial(g);
    Material grey;
    grey.name = "Grey Ball";
    grey.baseColor = float3(0.18f, 0.18f, 0.18f);   // gris 18 %
    grey.roughness = 0.85f;
    grey.specular = 0.35f;
    m_matGrey = m_scene.addMaterial(grey);
    Material chrome;
    chrome.name = "Chrome Ball";
    chrome.baseColor = float3(0.96f, 0.96f, 0.97f);
    chrome.metallic = 1.0f;
    chrome.roughness = 0.02f;
    m_matChrome = m_scene.addMaterial(chrome);
    Material def;
    def.name = "Default";
    def.baseColor = float3(0.5f, 0.5f, 0.52f);
    def.roughness = 0.55f;
    m_matDefault = m_scene.addMaterial(def);

    Camera& c = m_scene.camera;
    c.target = float3(0, 1.05f, 0) * kWorldScale;
    c.distance = 5.6f * kWorldScale;
    c.yaw = 0.48f;
    c.pitch = 0.17f;
    c.fovY = radians(32.0f);
    setSettings(m_settings);
}

void PlasmaScene::setSettings(const ViewSettings& s) {
    m_settings = s;
    syncRenderSettings();
    syncEnvironment();
    m_objectsDirty = true;
}

void PlasmaScene::readSettings(const Json& j) {
    ViewSettings& s = m_settings;
    s.quality = str(j["quality"], s.quality);
    if (s.quality != "rt" && s.quality != "hq" && s.quality != "pt") s.quality = "rt";
    s.ev = num(j["ev"], s.ev);
    s.tonemapper = (int)num(j["tonemapper"], (float)s.tonemapper);
    s.vignette = num(j["vignette"], s.vignette);
    s.envIntensity = num(j["envIntensity"], s.envIntensity);
    s.envRotation = num(j["envRotation"], s.envRotation);
    s.envSun = flag(j["envSun"], s.envSun);
    s.background = str(j["background"], s.background);
    s.bgColor = f3(j["bgColor"], s.bgColor);
    s.bgColor2 = f3(j["bgColor2"], s.bgColor2);
    s.ground = str(j["ground"], s.ground);
    s.groundColor = f3(j["groundColor"], s.groundColor);
    s.groundRoughness = num(j["groundRoughness"], s.groundRoughness);
    s.lookdevBalls = flag(j["lookdevBalls"], s.lookdevBalls);
    s.ballsSide = str(j["ballsSide"], s.ballsSide);
    s.ballsScale = num(j["ballsScale"], s.ballsScale);
    s.ao = flag(j["ao"], s.ao);
    s.aoRadius = num(j["aoRadius"], s.aoRadius);
    s.samples = std::max(1, (int)num(j["samples"], (float)s.samples));
    s.bounces = std::max(1, (int)num(j["bounces"], (float)s.bounces));
    s.denoise = flag(j["denoise"], s.denoise);
    s.wireframe = (int)num(j["wireframe"], (float)s.wireframe);
}

void PlasmaScene::syncRenderSettings() {
    const ViewSettings& s = m_settings;
    RenderSettings& rs = m_rs;
    const float h = std::max(m_bmax.y - m_floorY, 1.0f);   // hauteur de la figurine
    rs.raster = s.quality != "pt";
    rs.ddgi = false;
    rs.exposure = std::pow(2.0f, s.ev);
    rs.tonemapper = std::min(3, std::max(0, s.tonemapper));
    rs.vignette = s.vignette;
    rs.msaaSamples = s.quality == "hq" ? 8 : 4;
    rs.ssao = s.ao && s.quality == "rt";
    rs.ssaoRadius = s.aoRadius * h;
    // HQ : le raster rapproché du path tracer (ombres et reflets tracés, occlusion par rayons) ; bâtit le TLAS
    rs.rasterRT = s.quality == "hq";
    rs.rasterAO = s.ao ? s.aoRadius * h * 2.0f : 0.0f;
    rs.rtReflections = true;
    rs.rtSunShadows = true;
    rs.rasterEnvSun = s.envSun;
    rs.maxSamples = s.samples;
    rs.maxBounces = s.bounces;
    rs.denoise = s.denoise;
    rs.oidn = true;
    rs.dlss = true;
    rs.wireframe = std::min(2, std::max(0, s.wireframe));
    rs.editorGrid = 0.0f;
    rs.selectionStyle = 1;
    rs.selectionAge = 10.0f;
    rs.bevel = false;
    rs.rasterBevel = false;
}

void PlasmaScene::syncEnvironment() {
    const ViewSettings& s = m_settings;
    Environment& e = m_scene.env;
    e.hdri = m_env;
    e.hdriIntensity = s.envIntensity;
    e.hdriRotation = s.envRotation;
    e.visibleToCamera = s.background == "hdri";
    e.intensity = 1.0f;
    e.ambient = float3(0.0f);
    e.hemiIntensity = 0.0f;
    const float ex = std::pow(2.0f, s.ev);
    const int tm = std::min(3, std::max(0, s.tonemapper));
    const float3 top = inverseTone(s.bgColor, tm, ex);
    if (s.background == "gradient") {
        e.top = top;
        e.bottom = inverseTone(s.bgColor2, tm, ex);
        e.horizon = inverseTone(lerp3(s.bgColor, s.bgColor2, 0.5f), tm, ex);
    } else {
        e.top = e.horizon = e.bottom = top;
    }
    Material& g = m_scene.materials[m_matGround];
    g.baseColor = linear(s.groundColor);
    g.roughness = s.groundRoughness;
    g.specular = 0.4f;
}

void PlasmaScene::setEnvironment(std::shared_ptr<EnvImage> env) {
    m_env = env;
    // rotation proposée (comme la scène LookDev de l'éditeur) : le soleil de l'image derrière la caméra, à sa droite
    m_suggestedRotation = 0.0f;
    if (env && env->width && env->height) {
        float peak = 0;
        double mean = 0;
        uint32_t px = 0;
        for (uint32_t y = 0; y < env->height; ++y)
            for (uint32_t x = 0; x < env->width; ++x) {
                const float3 c = env->texel(x, y);
                const float l = 0.2126f * c.x + 0.7152f * c.y + 0.0722f * c.z;
                mean += l;
                if (l > peak) { peak = l; px = x; }
            }
        mean /= (double)env->width * env->height;
        if (peak > 30.0f * (float)mean) {
            const float az = ((px + 0.5f) / env->width - 0.5f) * 2.0f * kPi;
            const float rr = radians(145.0f) - az;
            m_suggestedRotation = std::atan2(std::sin(rr), std::cos(rr));
        }
    }
    syncEnvironment();
}

std::string PlasmaScene::addMesh(const Json& h, const std::vector<uint8_t>& d) {
    const std::string id = h["id"].str();
    const size_t v = (size_t)h["v"].num(), i = (size_t)h["i"].num();
    const bool hasN = flag(h["n"], false), hasUV = flag(h["uv"], false);
    const size_t need = v * 12 + (hasN ? v * 12 : 0) + (hasUV ? v * 8 : 0) + i * 4;
    if (id.empty() || v == 0 || i % 3 != 0 || d.size() < need) return "données incomplètes (" + id + ")";
    const float* P = (const float*)d.data();
    const float* N = hasN ? P + v * 3 : nullptr;
    const float* T = hasUV ? P + v * 3 + (hasN ? v * 3 : 0) : nullptr;
    const uint32_t* I = (const uint32_t*)(d.data() + v * 12 + (hasN ? v * 12 : 0) + (hasUV ? v * 8 : 0));
    MeshData m;
    m.vertices.resize(v);
    for (size_t k = 0; k < v; ++k) {
        Vertex& x = m.vertices[k];
        x.pos = float3(P[k * 3], P[k * 3 + 1], P[k * 3 + 2]);
        x.nrm = N ? float3(N[k * 3], N[k * 3 + 1], N[k * 3 + 2]) : float3(0, 1, 0);
        x.uv = T ? float2(T[k * 2], T[k * 2 + 1]) : float2(0, 0);
    }
    m.indices.assign(I, I + i);
    for (uint32_t& x : m.indices) if (x >= v) return "indice hors du maillage (" + id + ")";
    if (!N) smoothNormals(m);
    auto it = m_meshIndex.find(id);
    if (it != m_meshIndex.end()) {
        m_scene.meshes[it->second] = std::move(m);
        ++m_scene.geometryVersion;
    } else {
        m_meshIndex[id] = m_scene.addMesh(id, std::move(m));
    }
    m_objectsDirty = true;
    return {};
}

std::string PlasmaScene::updateVertices(const Json& h, const std::vector<uint8_t>& d, Renderer& r) {
    auto it = m_meshIndex.find(h["id"].str());
    if (it == m_meshIndex.end()) return "maillage inconnu (" + h["id"].str() + ")";
    MeshData& m = m_scene.meshes[it->second];
    const size_t v = (size_t)h["v"].num();
    const bool hasN = flag(h["n"], true);
    if (v != m.vertices.size() || d.size() < v * (hasN ? 24 : 12)) return "nombre de sommets différent (" + h["id"].str() + ")";
    const float* P = (const float*)d.data();
    const float* N = hasN ? P + v * 3 : nullptr;
    for (size_t k = 0; k < v; ++k) {
        m.vertices[k].pos = float3(P[k * 3], P[k * 3 + 1], P[k * 3 + 2]);
        if (N) m.vertices[k].nrm = float3(N[k * 3], N[k * 3 + 1], N[k * 3 + 2]);
    }
    if (!N) smoothNormals(m);
    // déjà sur le GPU : les sommets sont réécrits en place (le BLAS sera refait une fois la pose immobile)
    if (m_uploaded == m_scene.geometryVersion) r.updateMeshVertices(it->second, m.vertices);
    m_poseDirty = true;
    m_poseAt = nowSeconds();
    return {};
}

void PlasmaScene::dropMesh(const std::string& id) {
    auto it = m_meshIndex.find(id);
    if (it == m_meshIndex.end()) return;
    const int idx = it->second;
    m_scene.meshes.erase(m_scene.meshes.begin() + idx);
    m_scene.meshNames.erase(m_scene.meshNames.begin() + idx);
    m_meshIndex.erase(it);
    for (auto& kv : m_meshIndex) if (kv.second > idx) --kv.second;
    ++m_scene.geometryVersion;
    m_objectsDirty = true;
}

void PlasmaScene::reset() {
    const int keepMeshes = std::max(m_meshDisc, std::max(m_meshCyclo, m_meshBall)) + 1;
    const int keepMats = std::max(std::max(m_matGround, m_matGrey), std::max(m_matChrome, m_matDefault)) + 1;
    m_scene.meshes.resize(keepMeshes);
    m_scene.meshNames.resize(keepMeshes);
    m_scene.materials.resize(keepMats);
    m_scene.textures.clear();
    m_meshIndex.clear();
    m_matIndex.clear();
    m_texIndex.clear();
    m_objects.clear();
    m_selection.clear();
    ++m_scene.geometryVersion;
    m_objectsDirty = true;
}

void PlasmaScene::rebuildCyclo() {
    const float h = std::max(m_bmax.y - m_floorY, 0.5f);
    if (std::fabs(h - m_cycloH) < 0.05f * m_cycloH) return;
    m_cycloH = h;
    m_scene.meshes[m_meshCyclo] = makeCyclo(h);
    ++m_scene.geometryVersion;
}

void PlasmaScene::rebuildObjects() {
    m_objectsDirty = false;
    const ViewSettings& s = m_settings;
    std::vector<Object>& objs = m_scene.objects;
    objs.clear();
    const float h = std::max(m_bmax.y - m_floorY, 0.5f);
    const float cx = (m_bmin.x + m_bmax.x) * 0.5f, cz = (m_bmin.z + m_bmax.z) * 0.5f;
    if (s.ground == "floor" || s.ground == "cyclo") {
        Object o;
        o.name = s.ground == "floor" ? "Floor" : "Cyclo";
        o.part = "GROUND";
        o.mesh = s.ground == "floor" ? m_meshDisc : m_meshCyclo;
        o.material = m_matGround;
        o.position = float3(cx, m_floorY - 0.002f * h, cz);
        o.selectable = false;
        objs.push_back(o);
    }
    if (s.lookdevBalls) {
        const float r = 0.09f * h * std::max(0.2f, s.ballsScale);
        const bool left = s.ballsSide == "left";
        const float x0 = left ? m_bmin.x - 0.3f * h - r : m_bmax.x + 0.3f * h + r;
        const float step = (left ? -1.0f : 1.0f) * 2.6f * r;
        for (int k = 0; k < 2; ++k) {
            Object o;
            o.name = k == 0 ? "Grey Ball" : "Chrome Ball";
            o.part = "LOOKDEV";
            o.mesh = m_meshBall;
            o.material = k == 0 ? m_matGrey : m_matChrome;
            o.position = float3(x0 + step * k, m_floorY + r, cz);
            o.scale = float3(r, r, r);
            o.selectable = false;
            objs.push_back(o);
        }
    }
    m_extraCount = (int)objs.size();
    m_selected = -1;
    m_extraSel.clear();
    for (const auto& kv : m_objects) {
        const JsObject& j = kv.second;
        auto mi = m_meshIndex.find(j.mesh);
        if (mi == m_meshIndex.end() || !j.visible) continue;
        auto ma = m_matIndex.find(j.material);
        Object o;
        o.name = kv.first;
        o.mesh = mi->second;
        o.material = ma == m_matIndex.end() ? m_matDefault : ma->second;
        o.position = j.p * kWorldScale;
        o.rot = j.q;
        o.useRot = true;
        o.scale = j.s * kWorldScale;
        o.ghost = j.ghost;
        const int idx = (int)objs.size();
        objs.push_back(o);
        if (std::find(m_selection.begin(), m_selection.end(), kv.first) != m_selection.end()) {
            if (m_selected < 0) m_selected = idx;
            else m_extraSel.push_back(idx);
        }
    }
}

void PlasmaScene::prepareFrame(Renderer& r, uint32_t, uint32_t) {
    if (m_objectsDirty) rebuildObjects();
    // pose posée depuis un instant : BLAS refaits (ray tracing, path tracing) avec la nouvelle géométrie
    if (m_poseDirty && nowSeconds() - m_poseAt > 0.35) {
        m_poseDirty = false;
        if (m_settings.quality != "rt") ++m_scene.geometryVersion;
    }
    r.setExtraSelection(m_extraSel);
    m_uploaded = m_scene.geometryVersion;   // render() charge cette version si elle a changé
}

std::string PlasmaScene::apply(const Json& h, const std::vector<uint8_t>& d, const std::shared_ptr<Texture>& tex, Renderer& r) {
    const std::string c = h["cmd"].str();
    std::string err;
    if (c == "mesh") {
        err = addMesh(h, d);
    } else if (c == "verts") {
        err = updateVertices(h, d, r);
    } else if (c == "dropMesh") {
        dropMesh(h["id"].str());
    } else if (c == "texture") {
        if (!tex) return {};
        const std::string id = h["id"].str();
        auto it = m_texIndex.find(id);
        if (it != m_texIndex.end()) {
            m_scene.textures[it->second] = *tex;
            ++m_scene.geometryVersion;
        } else {
            m_texIndex[id] = m_scene.addTexture(*tex);
        }
    } else if (c == "material") {
        const std::string id = h["id"].str();
        Material m;
        m.name = id;
        m.baseColor = f3(h["color"], float3(0.5f, 0.5f, 0.5f));
        m.roughness = num(h["rough"], 0.5f);
        m.metallic = num(h["metal"], 0.0f);
        m.specular = num(h["spec"], 0.5f);
        m.coat = num(h["coat"], 0.0f);
        m.coatRoughness = num(h["coatRough"], 0.05f);
        m.subsurface = num(h["sss"], 0.0f);
        m.sssRadius = f3(h["sssRadius"], m.sssRadius);
        m.emission = f3(h["emissive"], float3(0, 0, 0));
        m.emissionStrength = num(h["emissiveStrength"], 0.0f);
        const std::string t = h["tex"].str();
        auto ti = m_texIndex.find(t);
        m.baseColorTex = (!t.empty() && ti != m_texIndex.end()) ? ti->second : -1;
        auto it = m_matIndex.find(id);
        if (it != m_matIndex.end()) m_scene.materials[it->second] = m;
        else m_matIndex[id] = m_scene.addMaterial(m);
        m_objectsDirty = true;
    } else if (c == "object") {
        const std::string id = h["id"].str();
        auto it = std::find_if(m_objects.begin(), m_objects.end(), [&](const auto& kv) { return kv.first == id; });
        if (it == m_objects.end()) { m_objects.push_back({id, JsObject{}}); it = m_objects.end() - 1; }
        JsObject& o = it->second;
        o.mesh = str(h["mesh"], o.mesh);
        o.material = str(h["material"], o.material);
        o.p = f3(h["p"], o.p);
        o.s = f3(h["s"], o.s);
        const Json& q = h["q"];
        if (q.type == Json::Array && q.a.size() >= 4) o.q = float4((float)q[0].num(), (float)q[1].num(), (float)q[2].num(), (float)q[3].num(1));
        o.visible = flag(h["visible"], o.visible);
        o.ghost = flag(h["ghost"], o.ghost);
        m_objectsDirty = true;
    } else if (c == "remove") {
        const std::string id = h["id"].str();
        m_objects.erase(std::remove_if(m_objects.begin(), m_objects.end(), [&](const auto& kv) { return kv.first == id; }), m_objects.end());
        m_objectsDirty = true;
    } else if (c == "camera") {
        const float3 pos = f3(h["pos"], m_scene.camera.eye() / kWorldScale) * kWorldScale;
        const float3 tgt = f3(h["target"], m_scene.camera.target / kWorldScale) * kWorldScale;
        const float3 off = pos - tgt;
        const float dist = std::max(length(off), 1e-4f);
        Camera& cam = m_scene.camera;
        cam.target = tgt;
        cam.distance = dist;
        cam.pitch = std::asin(std::min(1.0f, std::max(-1.0f, off.y / dist)));
        cam.yaw = std::atan2(off.x, off.z);
        cam.fovY = radians(num(h["fov"], degrees(cam.fovY)));
        cam.focusDistance = dist;
    } else if (c == "settings") {
        readSettings(h);
        syncRenderSettings();
        syncEnvironment();
        m_objectsDirty = true;
    } else if (c == "bounds") {
        m_bmin = f3(h["min"], m_bmin / kWorldScale) * kWorldScale;
        m_bmax = f3(h["max"], m_bmax / kWorldScale) * kWorldScale;
        m_floorY = num(h["floorY"], m_bmin.y / kWorldScale) * kWorldScale;
        rebuildCyclo();
        syncRenderSettings();
        m_objectsDirty = true;
    } else if (c == "select") {
        m_selection.clear();
        const Json& ids = h["ids"];
        for (const Json& x : ids.a) if (x.type == Json::String) m_selection.push_back(x.s);
        m_objectsDirty = true;
    } else if (c == "reset") {
        reset();
    } else {
        return "commande inconnue";
    }
    r.resetAccumulation();
    return err;
}

void PlasmaScene::buildTestScene() {
    reset();
    MeshData ball = makeShaderBall(0.5f);
    m_meshIndex["ball"] = m_scene.addMesh("ball", ball);
    m_meshIndex["box"] = m_scene.addMesh("box", makeBox(float3(-0.3f, 0, -0.3f), float3(0.3f, 0.6f, 0.3f)));
    Material clay;
    clay.baseColor = float3(0.42f, 0.43f, 0.45f);
    clay.roughness = 0.56f;
    clay.coat = 0.12f;
    clay.coatRoughness = 0.55f;
    m_matIndex["clay"] = m_scene.addMaterial(clay);
    Material skin;
    skin.baseColor = float3(0.2f, 0.33f, 0.08f);
    skin.roughness = 0.62f;
    m_matIndex["skin"] = m_scene.addMaterial(skin);
    JsObject a;
    a.mesh = "ball";
    a.material = "clay";
    a.p = float3(-0.35f, 0, 0);
    a.s = float3(1.6f, 1.6f, 1.6f);
    m_objects.push_back({"ball", a});
    JsObject b;
    b.mesh = "box";
    b.material = "skin";
    b.p = float3(0.45f, 0, 0.1f);
    b.q = float4(0, std::sin(0.3f), 0, std::cos(0.3f));
    m_objects.push_back({"box", b});
    m_bmin = float3(-0.8f, 0, -0.5f) * kWorldScale;
    m_bmax = float3(0.8f, 1.7f, 0.5f) * kWorldScale;
    m_floorY = 0.0f;
    rebuildCyclo();
    m_scene.camera.target = float3(0.1f, 0.75f, 0) * kWorldScale;
    m_scene.camera.distance = 4.2f * kWorldScale;
    m_objectsDirty = true;
}

} // namespace plasma
