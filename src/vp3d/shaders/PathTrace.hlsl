// vp3d progressive path tracer (inline ray tracing, DXR 1.1).
// Features: GGX/Lambert BSDF with VNDF sampling, area lights with MIS,
// rough dielectrics, random-walk subsurface scattering, Cycles-style bevel
// normals, thin-lens depth of field, procedural ground grid.
#include "Common.hlsli"
#define FP_SAMPLE(t, uv) gTextures[NonUniformResourceIndex(t)].SampleLevel(gLinearWrap, (uv), 1.0)   // (mip 1: the finest level aliased into a dot pattern seen close)
#include "Fingerprint.hlsli"

struct Hit {
    float t;
    float3 P;
    float3 N;    // shading normal, facing the incoming ray side
    float3 Ng;   // geometric normal, facing the incoming ray side
    uint inst;
    bool front;  // ray hit the outward side
    float2 uv;   // texture coordinates of the hit point
    float3 Po;   // object space position and geometric normal (roughness mask projection)
    float3 No;
    // > 0: the normal was bent by the bevel (a rounded edge). The rounded surface sees the directions under the plane of
    // its flat face, past the edge: such a ray starts this far along the bent normal (out of the sharp corner) instead
    // of being dropped (BrickIt 25/11/2026: a dark line along the bevels, the light lost there).
    float lift;
};

struct Surf {
    float3 base;
    float rough;
    float metal;
    float spec;
    float trans;
    float ior;
    float sss;
    float3 sssR;
    float3 emission;
    float bevel;
    float coat;
    float coatRough;
    uint flags;
};

// ---------------------------------------------------------------------------
// Geometry

float3 OffsetRay(float3 p, float3 n) {
    float s = 1e-4 * (1.0 + max(abs(p.x), max(abs(p.y), abs(p.z))));
    return p + n * s;
}

void FetchTriangle(uint inst, uint prim, out GpuVertex v0, out GpuVertex v1, out GpuVertex v2) {
    GpuInstance gi = gInst[inst];
    uint b = gi.indexOffset + prim * 3;
    v0 = gVerts[gIndices[b + 0] + gi.vertexOffset];
    v1 = gVerts[gIndices[b + 1] + gi.vertexOffset];
    v2 = gVerts[gIndices[b + 2] + gi.vertexOffset];
}

// Interpolated object normal transformed to world space (outward, unflipped).
float3 WorldNormal(uint inst, uint prim, float2 bc, float3x4 w2o, out float3 ngOut) {
    GpuVertex v0, v1, v2;
    FetchTriangle(inst, prim, v0, v1, v2);
    float3 ns = v0.nrm * (1.0 - bc.x - bc.y) + v1.nrm * bc.x + v2.nrm * bc.y;
    float3 ng = cross(v1.pos - v0.pos, v2.pos - v0.pos);
    float3x3 m = (float3x3)w2o;
    ns = normalize(mul(ns, m));
    ng = normalize(mul(ng, m));
    if (dot(ng, ns) < 0) ng = -ng;
    if (F.flags & FRAME_FLAG_FLAT_SHADING) ns = ng;
    ngOut = ng;
    return ns;
}

bool TraceClosest(float3 o, float3 d, float tmax, uint mask, out Hit h) {
    RayQuery<RAY_FLAG_FORCE_OPAQUE | RAY_FLAG_SKIP_PROCEDURAL_PRIMITIVES> q;
    RayDesc r;
    r.Origin = o; r.Direction = d; r.TMin = 0.0; r.TMax = tmax;
    q.TraceRayInline(gScene, RAY_FLAG_NONE, mask, r);
    q.Proceed();
    h = (Hit)0;
    if (q.CommittedStatus() != COMMITTED_TRIANGLE_HIT) return false;
    h.t = q.CommittedRayT();
    h.inst = q.CommittedInstanceID();
    float3 ng;
    float3 ns = WorldNormal(h.inst, q.CommittedPrimitiveIndex(), q.CommittedTriangleBarycentrics(),
                            q.CommittedWorldToObject3x4(), ng);
    h.front = dot(ng, d) < 0;
    if (!h.front) { ng = -ng; ns = -ns; }
    if (dot(ns, -d) <= 0.0) ns = ng;
    h.P = o + d * h.t;
    h.N = ns;
    {
        GpuVertex v0, v1, v2;
        FetchTriangle(h.inst, q.CommittedPrimitiveIndex(), v0, v1, v2);
        float2 bc = q.CommittedTriangleBarycentrics();
        h.uv = v0.uv * (1.0 - bc.x - bc.y) + v1.uv * bc.x + v2.uv * bc.y;
    }
    h.Ng = ng;
    float3x4 w2o = q.CommittedWorldToObject3x4();
    h.Po = mul(w2o, float4(h.P, 1));
    h.No = mul((float3x3)w2o, ng);
    return true;
}

bool Occluded(float3 o, float3 d, float tmax) {
    RayQuery<RAY_FLAG_FORCE_OPAQUE | RAY_FLAG_ACCEPT_FIRST_HIT_AND_END_SEARCH | RAY_FLAG_SKIP_PROCEDURAL_PRIMITIVES> q;
    RayDesc r;
    r.Origin = o; r.Direction = d; r.TMin = 0.0; r.TMax = tmax;
    q.TraceRayInline(gScene, RAY_FLAG_NONE, MASK_OPAQUE, r);
    q.Proceed();
    return q.CommittedStatus() == COMMITTED_TRIANGLE_HIT;
}

void Basis(float3 n, out float3 t, out float3 b) {
    float s = n.z >= 0 ? 1.0 : -1.0;
    float a = -1.0 / (s + n.z);
    float c = n.x * n.y * a;
    t = float3(1.0 + s * n.x * n.x * a, s * c, -s * n.x);
    b = float3(c, s + n.y * n.y * a, -n.y);
}

float3 CosineHemisphere(float3 n, float2 u) {
    float r = sqrt(u.x), phi = 2.0 * PI * u.y;
    float3 t, b;
    Basis(n, t, b);
    return normalize(t * (r * cos(phi)) + b * (r * sin(phi)) + n * sqrt(max(0.0, 1.0 - u.x)));
}

float3 UniformSphere(float2 u) {
    float z = 1.0 - 2.0 * u.x;
    float r = sqrt(max(0.0, 1.0 - z * z));
    float phi = 2.0 * PI * u.y;
    return float3(r * cos(phi), r * sin(phi), z);
}

float2 ConcentricDisk(float2 u) {
    float2 o = 2.0 * u - 1.0;
    if (o.x == 0 && o.y == 0) return 0;
    float r, th;
    if (abs(o.x) > abs(o.y)) { r = o.x; th = (PI / 4.0) * (o.y / o.x); }
    else { r = o.y; th = PI / 2.0 - (PI / 4.0) * (o.x / o.y); }
    return r * float2(cos(th), sin(th));
}

// ---------------------------------------------------------------------------
// Bevel shader (BrickIt 25/11/2026, Wzx: « retravaille totalement le round edge qui ne semble quasiment pas fonctionner »).
// The former one (three random probes around the point, as the Bevel node of Cycles) gave a faint, noisy rounding: most
// probes missed the neighbouring face. This is the bevel of the raster view (Raster.hlsl, RasterBevel), which Wzx
// finds right: rays along the surface, from just under it (a convex edge: the ray leaves the part through the next
// face) and from just over it (a concave edge), find the neighbouring faces within the radius and their distance; the
// normal turns to the bisector of the two faces as on a fillet (half way at the edge, unchanged at the radius). No
// noise: the same normal at every sample.
bool BevelRay(Hit h, float3 dir, bool inside, float eps, float tmax, inout float3 nb[4], inout float db[4], inout uint nbN,
           inout float3 eb[4], inout bool ib[4]) {
    RayQuery<RAY_FLAG_FORCE_NON_OPAQUE | RAY_FLAG_SKIP_PROCEDURAL_PRIMITIVES> q;
    RayDesc r;
    r.Origin = h.P + h.Ng * (inside ? -eps : eps) - dir * eps; r.Direction = dir; r.TMin = 0.0; r.TMax = tmax + eps;
    q.TraceRayInline(gScene, RAY_FLAG_NONE, MASK_OPAQUE | MASK_GLASS, r);
    while (q.Proceed()) {
        if (q.CandidateType() == CANDIDATE_NON_OPAQUE_TRIANGLE && q.CandidateInstanceID() == h.inst)
            q.CommitNonOpaqueTriangleHit();
    }
    if (q.CommittedStatus() != COMMITTED_TRIANGLE_HIT) return false;
    float3 ng;
    float3 nh = WorldNormal(h.inst, q.CommittedPrimitiveIndex(), q.CommittedTriangleBarycentrics(), q.CommittedWorldToObject3x4(), ng);
    // A ray from inside must leave the part through the face it meets, a ray from outside must enter it. Closer to the
    // edge than eps, the start of a ray going away from the edge is past the neighbouring face: it met that face from
    // the wrong side and its reversed normal cancelled the rounding (a dark hairline along every bevel, 25/11/2026).
    if ((dot(ng, dir) > 0) != inside) return false;
    // a face met from inside, under the surface, that does not reach the edge: the surface goes on over it (the walls of
    // the hollows under a round tile, up against its top: the bevel took them for the edge and drew chords, a polygon
    // round the rim, Wzx 03/12/2026). Just past the hit, over the surface, a ray down must find nothing of the part.
    if (inside) {
        RayQuery<RAY_FLAG_FORCE_NON_OPAQUE | RAY_FLAG_SKIP_PROCEDURAL_PRIMITIVES> p;
        RayDesc pr;
        pr.Origin = r.Origin + dir * (q.CommittedRayT() + eps * 0.5) + h.Ng * (eps * 2.0); pr.Direction = -h.Ng; pr.TMin = 0.0; pr.TMax = eps * 3.0;
        p.TraceRayInline(gScene, RAY_FLAG_NONE, MASK_OPAQUE | MASK_GLASS, pr);
        while (p.Proceed()) {
            if (p.CandidateType() == CANDIDATE_NON_OPAQUE_TRIANGLE && p.CandidateInstanceID() == h.inst)
                p.CommitNonOpaqueTriangleHit();
        }
        if (p.CommittedStatus() == COMMITTED_TRIANGLE_HIT) return false;
    }
    if (dot(nh, h.N) > 0.9 || abs(dot(ng, h.Ng)) > 0.98) return false;   // the same (curved) surface, or a coplanar triangle
    // the distance to the edge across it, not along the ray: the rays go 4 (8) ways, a round edge meets them at every
    // angle; along the ray the width of the rounding swelled between them and the edge looked a polygon of 8 or 16
    // sides, HD or not (Wzx 03/12/2026: « le bevel utilise toujours celui de la pièce low »). Across: the distance to
    // the line where the neighbouring face meets this one
    const float3 ngt = ng - dot(ng, h.Ng) * h.Ng;
    const float lt = length(ngt);
    const float d = max(q.CommittedRayT() - eps, 0.0) * (lt > 1e-4 ? abs(dot(dir, ngt)) / lt : 1.0);
    const float3 e = lt > 1e-4 ? ngt / lt * (dot(dir, ngt) >= 0 ? 1.0 : -1.0) : dir;   // (towards the edge, across it)
    bool merged = false;
    [unroll] for (uint s = 0; s < 4; ++s) {
        if (s < nbN && !merged && dot(nb[s], nh) > 0.9) {
            if (d < db[s]) { db[s] = d; nb[s] = nh; eb[s] = e; ib[s] = inside; }
            merged = true;
        }
    }
    if (!merged && nbN < 4) { nb[nbN] = nh; db[nbN] = d; eb[nbN] = e; ib[nbN] = inside; ++nbN; }
    return true;
}

// fine: the camera ray (the diagonals too); the bounces: the 8 axis rays
float3 BevelNormal(Hit h, float radius, bool fine) {
    float3 T, B;
    Basis(h.Ng, T, B);
    const float eps = radius * 0.06;
    float3 nb[4], eb[4];
    float db[4];
    bool ib[4];
    uint nbN = 0;
    bool convex = false, concave = false;
    [unroll] for (uint k = 0; k < 8; ++k) {
        const float3 dir = (k & 1) ? ((k & 2) ? -B : B) : ((k & 2) ? -T : T);
        const bool hit = BevelRay(h, dir, k < 4, eps, radius * 1.415, nb, db, nbN, eb, ib);
        if (k < 4) convex = convex || hit; else concave = concave || hit;
    }
    if (!convex && !concave) return h.N;
    if (fine) {
        const float3 D1 = (T + B) * 0.70710678, D2 = (T - B) * 0.70710678;
        [unroll] for (uint k2 = 0; k2 < 8; ++k2) {
            if (k2 < 4 ? !convex : !concave) continue;
            const float3 dir = (k2 & 1) ? ((k2 & 2) ? -D2 : D2) : ((k2 & 2) ? -D1 : D1);
            BevelRay(h, dir, k2 < 4, eps, radius, nb, db, nbN, eb, ib);
        }
    }
    // one more ray per neighbouring face, straight across the edge (the way its nearest ray says the edge is): on a round
    // edge the 8 (16) rays meet it slanted, the nearest facet between two rays was missed and the width of the rounding
    // waved round the edge, a polygon of 16 sides, HD or not (Wzx 03/12/2026)
    [unroll] for (uint s4 = 0; s4 < 4; ++s4) {
        if (s4 >= nbN) break;
        float3 tn[4], te[4];
        float td[4];
        bool ti[4];
        uint tN = 0;
        if (BevelRay(h, eb[s4], ib[s4], eps, radius * 1.415, tn, td, tN, te, ti) && dot(tn[0], nb[s4]) > 0.9 && td[0] < db[s4]) { db[s4] = td[0]; nb[s4] = tn[0]; }
    }
    float3 sum = h.N;
    [unroll] for (uint s3 = 0; s3 < 4; ++s3) {
        if (s3 >= nbN) break;
        float t = 1.0 - min(db[s3] / radius, 1.0);
        sum += nb[s3] * (t * t * (3.0 - 2.0 * t));   // smooth: the bisector at the edge
    }
    const float3 n = normalize(sum);
    return dot(n, h.Ng) > 0.05 ? n : h.N;
}

// ---------------------------------------------------------------------------
// Materials

Surf MakeSurf(GpuMaterial m, Hit h) {
    Surf s;
    s.base = m.baseColor;
    if (m.baseColorTex != NO_TEXTURE)
        s.base *= gTextures[NonUniformResourceIndex(m.baseColorTex)].SampleLevel(gLinearWrap, h.uv, 0).rgb;
    if ((m.flags & MAT_FLAG_VCOLOR) && h.uv.y > 0.5) s.base = PrintColor(h.uv.x);   // a print (BrickIt)
    s.rough = m.roughness;
    s.metal = m.metallic;
    s.spec = m.specular;
    s.trans = m.transmission;
    s.ior = m.ior;
    s.sss = F.sssScale > 0 ? m.subsurface : 0.0;   // (sssScale 0: no random walk, the diffuse takes it all)
    s.sssR = m.sssRadius;
    s.emission = m.emission;
    s.bevel = m.bevelRadius;
    s.coat = m.coat;
    s.coatRough = m.coatRoughness;
    s.flags = m.flags;
    if (m.roughTex != NO_TEXTURE && (m.flags & MAT_FLAG_ROUGH_MAP))
        s.rough = saturate(RoughnessMap(m.roughTex, m.roughTexScale, h.Po, h.No, h.inst) * m.roughTexStrength);
    else if (m.roughTex != NO_TEXTURE) {   // fingerprints
        float fp = FingerprintMask(m.roughTex, m.roughTexScale, h.Po, h.No, h.inst) * m.roughTexStrength;
        s.rough = saturate(s.rough + fp);
        s.spec *= 1.0 - 0.35 * fp;
        s.coatRough = saturate(m.coatRoughness + fp * 1.2);
    }
    if (m.flags & MAT_FLAG_GRID) {
        // the very lines of the raster view (Raster.hlsl, GridColor): the screen derivatives of the grid coordinates
        // are rebuilt from the pixel footprint on the ground (stretched along the view at grazing angles), the
        // samples spread over the pixel antialias them as the raster does
        float g = F.gridScale;
        float dist = ViewDistance(h.P);
        const float pix = (F.orthoHalfH > 0 ? 2.0 * F.orthoHalfH : 2.0 * F.tanHalfFovY * dist) / max((float)F.resolution.y, 1.0);
        const float3 vd = F.orthoHalfH > 0 ? F.camFwd : normalize(h.P - F.camPos);
        const float cosV = max(abs(vd.y), 0.08);
        const float2 dv = length(vd.xz) > 1e-4 ? normalize(vd.xz) : float2(1, 0);
        const float2 fw = pix / g * sqrt(float2(dv.x * dv.x / (cosV * cosV) + dv.y * dv.y, dv.y * dv.y / (cosV * cosV) + dv.x * dv.x));
        float2 p = h.P.xz / g;
        float2 d = abs(frac(p + 0.5) - 0.5) / max(fw, 1e-4);
        float minor = 1 - saturate(min(d.x, d.y));
        float2 pm = p / 10.0;
        float2 dm = abs(frac(pm + 0.5) - 0.5) / max(fw / 10.0, 1e-4);
        float major = 1 - saturate(min(dm.x, dm.y) - 0.3);
        float fade = saturate(1.0 - dist / (g * 160.0));
        if (F.gridFadeR > 0) fade *= 1.0 - smoothstep(1.5 * F.gridFadeR, 3.0 * F.gridFadeR, length(h.P.xz - float2(F.gridFadeX, F.gridFadeZ)));
        if (F.gridLine != 0u) {   // the colour of the lines (Scene::gridLine), its opacity in the top byte
            float3 lc = float3(F.gridLine & 255u, (F.gridLine >> 8) & 255u, (F.gridLine >> 16) & 255u) / 255.0;
            lc = pow(lc, 2.2);
            s.base = lerp(s.base, lc, max(minor * 0.4, major * 0.8) * fade * ((F.gridLine >> 24) / 255.0));
        } else
            s.base = lerp(s.base, s.base * 2.2 + 0.015, max(minor * 0.4, major * 0.8) * fade);
    }
    return s;
}

float3 SchlickF(float3 f0, float c) {
    float t = pow(saturate(1.0 - c), 5.0);
    return f0 + (1.0 - f0) * t;
}

float D_GGX(float NoH, float a) {
    float a2 = a * a;
    float d = NoH * NoH * (a2 - 1.0) + 1.0;
    return a2 / (PI * d * d + 1e-12);
}

float G1_Smith(float NoX, float a) {
    float a2 = a * a;
    return 2.0 * NoX / (NoX + sqrt(a2 + (1.0 - a2) * NoX * NoX));
}

float G2_Smith(float NoL, float NoV, float a) {
    float a2 = a * a;
    float l = NoV * sqrt(a2 + (1.0 - a2) * NoL * NoL);
    float v = NoL * sqrt(a2 + (1.0 - a2) * NoV * NoV);
    return 2.0 * NoL * NoV / (l + v + 1e-12);
}

// Heitz 2018 visible normal sampling, local frame (z = normal).
float3 SampleVNDF(float3 Ve, float a, float2 u) {
    float3 Vh = normalize(float3(a * Ve.x, a * Ve.y, Ve.z));
    float lensq = Vh.x * Vh.x + Vh.y * Vh.y;
    float3 T1 = lensq > 0 ? float3(-Vh.y, Vh.x, 0) * rsqrt(lensq) : float3(1, 0, 0);
    float3 T2 = cross(Vh, T1);
    float r = sqrt(u.x), phi = 2.0 * PI * u.y;
    float t1 = r * cos(phi), t2 = r * sin(phi);
    float s = 0.5 * (1.0 + Vh.z);
    t2 = (1.0 - s) * sqrt(max(0.0, 1.0 - t1 * t1)) + s * t2;
    float3 Nh = t1 * T1 + t2 * T2 + sqrt(max(0.0, 1.0 - t1 * t1 - t2 * t2)) * Vh;
    return normalize(float3(a * Nh.x, a * Nh.y, max(1e-6, Nh.z)));
}

float3 SampleGGXHalf(float3 N, float3 V, float a, float2 u) {
    float3 T, B;
    Basis(N, T, B);
    float3 Vl = float3(dot(V, T), dot(V, B), dot(V, N));
    float3 Hl = SampleVNDF(Vl, a, u);
    return normalize(T * Hl.x + B * Hl.y + N * Hl.z);
}

float Alpha(float r) { return max(r * r, 0.0015); }
float3 SpecF0(Surf s) { return lerp(0.08 * s.spec.xxx, s.base, s.metal); }
float FresnelDielectric(float cosI, float eta);
// The Fresnel of the specular lobe at the cosine c: Schlick, or (MAT_FLAG_FRESNEL, dielectrics) the exact one of the
// index its F0 gives, as a renderer like Arnold computes it (BrickIt 24/11/2026: the reflections of the studio plastic
// were a quarter under those of the Arnold scene at 50 degrees).
float3 SpecFresnel(Surf s, float c) {
    if ((s.flags & MAT_FLAG_FRESNEL) && s.metal <= 0.0) {
        const float r = sqrt(clamp(0.08 * s.spec, 0.0, 0.98));
        return FresnelDielectric(saturate(c), (1.0 - r) / (1.0 + r)).xxx;
    }
    return SchlickF(SpecF0(s), c);
}
float DiffuseWeight(Surf s) { return (1.0 - s.metal) * (1.0 - s.trans); }

float CoatProbability(Surf s) { return s.coat > 0 ? 0.2 * s.coat : 0.0; }

float SpecularProbability(Surf s, float NoV) {
    float ws = Luminance(SpecFresnel(s, NoV)) + s.coat * 0.04;
    float wd = Luminance(s.base) * DiffuseWeight(s);
    if (wd <= 0.0) return 1.0;
    return clamp(ws / (ws + wd), 0.08, 0.92);
}

// Returns f * cos(theta_l); pdf is the solid-angle pdf of the lobe mixture.
float3 EvalBSDF(Surf s, float3 N, float3 V, float3 L, out float pdf) {
    pdf = 0;
    float NoL = dot(N, L), NoV = dot(N, V);
    if (NoL <= 0 || NoV <= 0) return 0;
    float3 H = normalize(V + L);
    float NoH = saturate(dot(N, H)), VoH = saturate(dot(V, H));
    float a = Alpha(s.rough);
    float D = D_GGX(NoH, a);
    float3 Fr = SpecFresnel(s, VoH);
    float3 spec = D * G2_Smith(NoL, NoV, a) * Fr / (4.0 * NoL * NoV);
    float3 diff = s.base * DiffuseWeight(s) * (1.0 - s.sss) / PI * (1.0 - Fr);
    float pSpec = SpecularProbability(s, NoV);
    float pdfSpec = D * G1_Smith(NoV, a) / (4.0 * NoV);
    float pdfDiff = NoL / PI;
    pdf = pSpec * pdfSpec + (1.0 - pSpec) * (1.0 - s.sss) * pdfDiff;
    float3 coat = 0;
    if (s.coat > 0) {
        float ac = Alpha(s.coatRough);
        float Dc = D_GGX(NoH, ac);
        float pCoat = CoatProbability(s);
        pdf = pCoat * Dc * G1_Smith(NoV, ac) / (4.0 * NoV) + (1.0 - pCoat) * pdf;
        float Fc = SchlickF(0.04.xxx, VoH).x * s.coat;
        coat = Dc * G2_Smith(NoL, NoV, ac) * Fc / (4.0 * NoL * NoV);
        spec *= 1.0 - Fc;
        diff *= 1.0 - Fc;
    }
    return (diff + spec + coat) * NoL;
}

float FresnelDielectric(float cosI, float eta) {
    float sinT2 = eta * eta * (1.0 - cosI * cosI);
    if (sinT2 > 1.0) return 1.0;
    float cosT = sqrt(1.0 - sinT2);
    float rs = (eta * cosI - cosT) / (eta * cosI + cosT);
    float rp = (cosI - eta * cosT) / (cosI + eta * cosT);
    return 0.5 * (rs * rs + rp * rp);
}

float PowerHeuristic(float a, float b) {
    float a2 = a * a;
    return a2 / (a2 + b * b + 1e-20);
}

// ---------------------------------------------------------------------------
// Lights & environment

// Gradient sky of the scene (no HDRI, or the background when the HDRI is hidden from the camera).
float3 Gradient(float3 d) {
    float y = d.y;
    float3 c = y > 0 ? lerp(F.envHorizon, F.envTop, pow(saturate(y), 0.6))
                     : lerp(F.envHorizon, F.envBottom, pow(saturate(-y), 0.4));
    return c * F.envIntensity;
}

bool EnvEnabled() { return (F.flags & FRAME_FLAG_ENV_MAP) != 0 && F.envW > 0; }

// Lat-long mapping of the HDRI: -Z is the centre of the image, +Y the top row, envRotation turns it around +Y.
float2 EnvDirToUV(float3 d) {
    float u = atan2(d.x, -d.z) * (0.5 / PI) + 0.5 - F.envRotation * (0.5 / PI);
    return float2(frac(u), acos(clamp(d.y, -1.0, 1.0)) / PI);
}

float3 EnvUVToDir(float2 uv) {
    float phi = (uv.x - 0.5) * 2.0 * PI + F.envRotation;
    float th = uv.y * PI;
    float s = sin(th);
    return float3(s * sin(phi), cos(th), -s * cos(phi));
}

float3 EnvMap(float3 d, float lod) {
    float2 uv = EnvDirToUV(d);
    uv.y = clamp(uv.y, 0.0005, 0.9995);   // the sampler wraps: keep the poles off the opposite row
    return gEnvTex.SampleLevel(gLinearWrap, uv, lod).rgb * F.envMapIntensity;
}

float3 Environment(float3 d) { return EnvEnabled() ? EnvMap(d, 0) : Gradient(d); }

// HDRI seen by a glossy ray without next-event estimation (GI probes): a mip blurred by the roughness, so that the
// sun does not make fireflies. Approximate: the reflections of rough surfaces are a little too soft.
float3 EnvironmentRough(float3 d, float rough) {
    return EnvEnabled() ? EnvMap(d, sqrt(saturate(rough)) * max(F.envMips - 3.0, 0.0)) : Gradient(d);
}

// What the camera sees where no object is hit (the HDRI can be hidden from the camera and still light the scene).
float3 Background(float3 d) {
    if (F.bgOverride.x >= 0) return F.bgOverride;   // (BrickIt: the colour of the floor behind, no horizon; the sky lights only)
    if (EnvEnabled() && !(F.flags & FRAME_FLAG_ENV_VISIBLE)) return Gradient(d);
    return Environment(d);
}

// Importance sampling of the HDRI. gEnvDist holds, for a W x H table of luminance * sin(theta):
// the table [W*H], then one CDF per row [H * (W+1)], then the CDF of the rows [H+1].
uint SearchCdf(uint base, uint n, float u) {
    uint lo = 0, hi = n;
    while (hi - lo > 1) {
        uint mid = (lo + hi) >> 1;
        if (gEnvDist[base + mid] <= u) lo = mid;
        else hi = mid;
    }
    return lo;
}

float EnvPdfUV(uint col, uint row, float sinTheta) {
    if (sinTheta <= 1e-6) return 0;
    return gEnvDist[row * F.envW + col] * F.envPdfScale / (2.0 * PI * PI * sinTheta);
}

// Direction towards the bright parts of the HDRI and its solid-angle pdf.
float3 EnvSample(float2 u, out float pdf) {
    uint W = F.envW, H = F.envH;
    uint marg = W * H + H * (W + 1);
    uint row = SearchCdf(marg, H, u.y);
    float r0 = gEnvDist[marg + row], r1 = gEnvDist[marg + row + 1];
    float dv = saturate((u.y - r0) / max(r1 - r0, 1e-12));
    uint cdf = W * H + row * (W + 1);
    uint col = SearchCdf(cdf, W, u.x);
    float c0 = gEnvDist[cdf + col], c1 = gEnvDist[cdf + col + 1];
    float du = saturate((u.x - c0) / max(c1 - c0, 1e-12));
    float2 uv = float2((col + du) / W, (row + dv) / H);
    pdf = EnvPdfUV(col, row, sin(uv.y * PI));
    return EnvUVToDir(uv);
}

float EnvPdf(float3 d) {
    float2 uv = EnvDirToUV(d);
    uint col = min((uint)(uv.x * F.envW), F.envW - 1), row = min((uint)(uv.y * F.envH), F.envH - 1);
    return EnvPdfUV(col, row, sqrt(saturate(1.0 - d.y * d.y)));
}

// Light seen through glass along a shadow ray: 0 when an opaque object blocks it, otherwise the product of the
// Fresnel transmission (and tint) of each glass surface crossed. A glass ball then casts a light shadow with a
// dark rim (grazing angles reflect), instead of no shadow at all. Glass instances are non-opaque in the TLAS.
float3 ShadowTransmittance(float3 o, float3 d, float tmax) {
    // opaque blockers first: one fast any-hit query (most shadow rays end here or see nothing at all)
    if (Occluded(o, d, tmax)) return 0;
    RayQuery<RAY_FLAG_SKIP_PROCEDURAL_PRIMITIVES> q;
    RayDesc r;
    r.Origin = o; r.Direction = d; r.TMin = 0.0; r.TMax = tmax;
    q.TraceRayInline(gScene, RAY_FLAG_NONE, MASK_GLASS, r);
    float3 T = 1;
    while (q.Proceed()) {
        if (q.CandidateType() != CANDIDATE_NON_OPAQUE_TRIANGLE) continue;
        uint inst = q.CandidateInstanceID();
        GpuMaterial m = gMats[gInst[inst].materialId];
        float3 ng;
        float3 n = WorldNormal(inst, q.CandidatePrimitiveIndex(), q.CandidateTriangleBarycentrics(),
                               q.CandidateWorldToObject3x4(), ng);
        bool entering = dot(n, d) < 0;
        T *= 1.0 - FresnelDielectric(abs(dot(n, d)), entering ? 1.0 / m.ior : m.ior);
        if (entering) T *= m.baseColor;
        if (max(T.x, max(T.y, T.z)) < 1e-3) q.Abort();
    }
    if (q.CommittedStatus() == COMMITTED_TRIANGLE_HIT || max(T.x, max(T.y, T.z)) < 1e-3) return 0;
    return T;
}

// Sampling of light li from P with the random numbers u (x picks nothing here). Rect lights: a point on the quad.
// Emissive objects: a direction in the cone of their bounding sphere (the shadow ray must then reach the object).
bool SampleOneLight(uint li, float3 P, float2 u, out float3 L, out float dist, out float3 Le, out float pdf) {
    GpuLight l = gLights[li];
    L = 0; dist = 0; Le = 0; pdf = 0;
    if (l.type == LIGHT_OBJECT) {
        float3 w = l.corner - P;
        float d2 = dot(w, w), r2 = l.area * l.area;
        if (d2 <= r2 * 1.0001) return false;
        float dc = sqrt(d2);
        w /= dc;
        float sin2 = r2 / d2;
        float cosMax = sqrt(max(0.0, 1.0 - sin2));
        float oneMinus = sin2 / (1.0 + cosMax);   // 1 - cosMax without cancellation for small, far objects
        float cosT = 1.0 - u.x * oneMinus;
        float sinT = sqrt(max(0.0, 1.0 - cosT * cosT));
        float phi = 2.0 * PI * u.y;
        float3 t, b;
        Basis(w, t, b);
        L = normalize(t * (sinT * cos(phi)) + b * (sinT * sin(phi)) + w * cosT);
        dist = dc + l.area;
        pdf = 1.0 / (2.0 * PI * oneMinus) / F.lightCount;
        Le = l.radiance;
        return true;
    }
    float3 X = l.corner + l.edgeU * u.x + l.edgeV * u.y;
    float3 d = X - P;
    dist = length(d);
    L = d / dist;
    float3 Nl = normalize(cross(l.edgeU, l.edgeV));
    float cosL = dot(-L, Nl);
    if (cosL <= 1e-4) return false;
    pdf = dist * dist / (cosL * l.area) / F.lightCount;
    Le = l.radiance * F.lightScale;
    return true;
}

bool SampleLight(float3 P, inout uint rng, out float3 L, out float dist, out float3 Le, out float pdf, out uint li) {
    L = 0; dist = 0; Le = 0; pdf = 0; li = 0;
    if (F.lightCount == 0) return false;
    li = min((uint)(Rnd(rng) * F.lightCount), F.lightCount - 1);
    return SampleOneLight(li, P, Rnd2(rng), L, dist, Le, pdf);
}

// Same as SampleLight, with the random numbers given by the caller (stratified over frames).
bool SampleLightU(float3 P, float3 us, out float3 L, out float dist, out float3 Le, out float pdf, out uint li) {
    L = 0; dist = 0; Le = 0; pdf = 0; li = 0;
    if (F.lightCount == 0) return false;
    li = min((uint)(us.x * F.lightCount), F.lightCount - 1);
    return SampleOneLight(li, P, us.yz, L, dist, Le, pdf);
}

// Instance of an area light quad (an emissive object is shaded as a surface, its light id only serves the sampling).
bool IsRectLight(GpuInstance gi) { return gi.lightId != NO_LIGHT && gLights[gi.lightId].type == LIGHT_RECT; }

// Pdf with which SampleLight picks the direction dir from o towards light lightId, hit at distance t.
float LightPdf(uint lightId, float3 o, float3 dir, float t) {
    GpuLight l = gLights[lightId];
    if (l.type == LIGHT_OBJECT) {
        float3 w = l.corner - o;
        float d2 = dot(w, w), r2 = l.area * l.area;
        if (d2 <= r2 * 1.0001) return 0;
        float sin2 = r2 / d2;
        float oneMinus = sin2 / (1.0 + sqrt(max(0.0, 1.0 - sin2)));
        return 1.0 / (2.0 * PI * oneMinus) / F.lightCount;
    }
    float3 Nl = normalize(cross(l.edgeU, l.edgeV));
    float cosL = abs(dot(dir, Nl));
    return t * t / (max(cosL, 1e-4) * l.area) / F.lightCount;
}

// Shadow test of a light sample from o: the light gets through glass (tinted), an emissive object must be the
// first opaque surface hit. Returns the transmittance (0 = blocked).
float3 LightVisibility(uint li, float3 o, float3 L, float dist) {
    GpuLight l = gLights[li];
    if (l.type == LIGHT_OBJECT) {
        Hit e;
        if (!TraceClosest(o, L, dist, MASK_OPAQUE, e) || e.inst != l.instance || !e.front) return 0;
        return ShadowTransmittance(o, L, e.t * 0.999);
    }
    return ShadowTransmittance(o, L, dist * 0.999);
}

// Next-event estimation from a surface point (returns MIS-weighted radiance): one light sample, plus one HDRI
// sample when the environment is an image (each strategy weighted against the BSDF sampling).
// HDRI next-event estimation only on the first vertices of a path (gEnvNee, set by TracePath): deeper vertices find
// the environment by BSDF sampling alone (full weight), which saves a long shadow ray per bounce.
static bool gEnvNee = true;
float3 DirectLight(Surf s, Hit h, float3 V, bool lambertOnly, inout uint rng) {
    float3 sum = 0;
    float3 o = OffsetRay(h.P, h.Ng);
    for (uint k = 0; k < 2; ++k) {
        float3 L, Le;
        float dist, lpdf;
        uint li = 0;
        if (k == 0) {
            if (!SampleLight(h.P, rng, L, dist, Le, lpdf, li)) continue;
        } else {
            if (!EnvEnabled() || !gEnvNee) break;
            L = EnvSample(Rnd2(rng), lpdf);
            if (lpdf <= 0) continue;
            dist = 1e30;
            Le = EnvMap(L, 0);
        }
        const bool low = dot(L, h.Ng) <= 0;
        if (low && (h.lift <= 0 || dot(L, h.N) <= 0)) continue;
        float bpdf;
        float3 f;
        if (lambertOnly) {
            float c = dot(h.N, L);
            if (c <= 0) continue;
            f = c / PI;
            bpdf = c / PI;
        } else {
            f = EvalBSDF(s, h.N, V, L, bpdf);
        }
        if (all(f <= 0)) continue;
        const float3 so = low ? OffsetRay(h.P + h.N * h.lift, h.Ng) : o;
        float3 T = k == 0 ? LightVisibility(li, so, L, dist) : ShadowTransmittance(so, L, 1e30);
        if (all(T <= 0)) continue;
        sum += f * Le * T / lpdf * PowerHeuristic(lpdf, bpdf);
    }
    return sum;
}

// ---------------------------------------------------------------------------
// Random-walk subsurface scattering. On success `h` becomes the exit point,
// with normals facing outwards.

// (BrickIt 24/11/2026, Wzx: « pas de contours blancs, un beau SSS diffus à la couleur de la brique ».) The former walk
// took its colour from the absorption along the path (albedo inversion): a short path, across an edge or a thin wall,
// came out nearly white, whatever the colour (white rims on dark bricks), and the light that crossed the wall of a
// hollow brick was lost in its dark inside (the bricks darkened). Now:
//  - the light takes the colour of the surface where it enters (the diffuse colour), once;
//  - it walks in a nearly white medium whose mean free path is the radius (one radius for the three channels: no hue
//    shift), so it comes out softened around its entry point, in the colour of the brick;
//  - the wall facing the one it entered by (the inside of a hollow brick, the other face of a plate) sends it back in:
//    it leaves by the face it came in or by a neighbouring one (edges and corners glow softly), never into the inside;
//  - nothing is absorbed on the way: the SSS softens the light, it does not darken the brick.
bool RandomWalk(inout Hit h, Surf s, inout float3 thr, inout uint rng) {
    const float3 r3 = max(s.sssR * F.sssScale, 1e-4);
    const float radius = (r3.x + r3.y + r3.z) / 3.0;
    const float3 nIn = h.Ng;
    thr *= saturate(s.base);

    float3 pos = OffsetRay(h.P, -h.Ng);
    float3 dir = CosineHemisphere(-h.Ng, Rnd2(rng));
    for (uint i = 0; i < 64; ++i) {
        const float t = -log(max(1.0 - Rnd(rng), 1e-7)) * radius;
        Hit e;
        if (TraceClosest(pos, dir, t, MASK_OPAQUE, e)) {
            // e normals face the ray (inwards)
            if (dot(-e.Ng, nIn) < -0.3) {   // the opposite wall: back in
                pos = OffsetRay(e.P, e.Ng);
                dir = reflect(dir, e.Ng);
                continue;
            }
            e.N = -e.N;   // outwards
            e.Ng = -e.Ng;
            e.front = true;
            h = e;
            return true;
        }
        pos += dir * t;
        dir = UniformSphere(Rnd2(rng));
        // a long walk (deep in a thick part) stops with the light back where it entered, as a plain diffuse bounce:
        // nothing is lost, the bricks keep their brightness whatever the SSS
        if (i > 12 && Rnd(rng) > 0.8) return true;
    }
    return true;
}

// ---------------------------------------------------------------------------

struct Guides {
    float3 albedo;
    float3 normal;   // shading normal (guide for the denoiser)
    float depth;
    uint id;
    float3 geom;     // geometric normal of the primary hit (stable under bevel jitter; used by reprojection)
};

// Indirect clamp: after a rough bounce, one light contribution is capped to F.indirectClamp (biased: removes the
// sparkles of rare bright paths, such as the sun reflected by the chrome ball onto the floor). 0 = off.
float3 Indirect(float3 c, bool roughSeen) {
    if (!roughSeen || F.indirectClamp <= 0) return c;
    float l = Luminance(c);
    return l > F.indirectClamp ? c * (F.indirectClamp / l) : c;
}

float3 TracePath(float3 o, float3 d, inout uint rng, inout Guides g) {
    float3 radiance = 0, thr = 1;
    bool specPrev = true;
    bool envNeeDone = false;   // the last next-event estimation also sampled the HDRI
    float prevPdf = 0;
    // Light that reaches a surface through glass is already counted by its next-event estimation (shadow rays
    // cross glass, see ShadowTransmittance): a path that crossed glass after such a surface does not add it again.
    bool neeDone = false, viaGlass = false;
    bool roughSeen = false;   // a rough (diffuse-like) bounce happened: see filterGlossy below
    bool glossyLast = false;  // the last bounce took a sharp lobe (varnish, smooth specular): F.envSpecBoost
    uint mask = 0xFF & ~MASK_LIGHT_HIDDEN;
    float horizonK = 0;       // the floor seen near the horizon melts into the plain background (BrickIt, 24/11/2026)
    uint glassFree = 0;       // glass crossed (or kept inside) without counting as a bounce
    for (uint bounce = 0; bounce <= F.maxBounces; ++bounce) {
        Hit h;
        if (!TraceClosest(o, d, 1e30, mask, h)) {
            float3 env = bounce == 0 ? Background(d) : Environment(d);
            if (bounce == 1 && glossyLast) env *= max(F.envSpecBoost, 0.0);   // (the first reflection seen by the camera)
            float w = 1.0;
            if (EnvEnabled() && bounce > 0 && envNeeDone) {   // the HDRI was also sampled by next-event estimation: MIS
                if (viaGlass && neeDone) w = 0.0;
                else if (!specPrev) w = PowerHeuristic(prevPdf, EnvPdf(d));
            }
            radiance += Indirect(thr * env * w, roughSeen);
            if (bounce == 0) { g.albedo = 1; g.normal = -d; g.geom = -d; g.depth = 1e6; g.id = 0; }
            break;
        }
        GpuInstance gi = gInst[h.inst];
        GpuMaterial gm = gMats[gi.materialId];
        bool objectLight = gi.lightId != NO_LIGHT && gLights[gi.lightId].type == LIGHT_OBJECT;

        if (gi.lightId != NO_LIGHT && !objectLight) {
            if (h.front && !(viaGlass && neeDone)) {
                float3 Le = gLights[gi.lightId].radiance * F.lightScale;
                float w = specPrev ? 1.0 : PowerHeuristic(prevPdf, LightPdf(gi.lightId, o, d, h.t));
                radiance += Indirect(thr * Le * w, roughSeen);
            }
            if (bounce == 0) { g.albedo = 1; g.normal = h.N; g.geom = h.Ng; g.depth = h.t; g.id = h.inst + 1; }
            break;
        }

        if (bounce == 0 && (gm.flags & MAT_FLAG_GRID) && F.bgOverride.x >= 0 && F.orthoHalfH <= 0)
            horizonK = 1 - smoothstep(0.03, 0.25, abs(d.y));
        Surf s = MakeSurf(gm, h);
        // Filter glossy: after a rough bounce, mirror-like surfaces are blurred to at least F.filterGlossy. The
        // caustics they would cast (sun seen in the chrome ball from the floor) are spread instead of fireflies.
        if (roughSeen && F.filterGlossy > 0) {
            s.rough = max(s.rough, F.filterGlossy);
            s.coatRough = max(s.coatRough, F.filterGlossy);
        }
        if (h.front) {
            // emissive objects are lights too (next-event estimation): MIS weight of the BSDF sampling
            float w = 1.0;
            if (objectLight && bounce > 0) {
                if (viaGlass && neeDone) w = 0.0;
                else if (!specPrev) w = PowerHeuristic(prevPdf, LightPdf(gi.lightId, o, d, h.t));
            }
            radiance += Indirect(thr * s.emission * w, roughSeen);
        }

        if ((F.flags & FRAME_FLAG_BEVEL) && s.bevel > 0 && h.front) {
            const float3 n0 = h.N;
            h.N = BevelNormal(h, s.bevel * F.bevelScale, bounce == 0);
            if (dot(h.N, n0) < 0.9995) h.lift = s.bevel * F.bevelScale * 1.5;
        }
        float3 V = -d;
        if (dot(h.N, V) <= 0) { h.N = h.Ng; h.lift = 0; }

        if (bounce == 0) {
            g.albedo = s.trans > 0.5 ? 1.0.xxx : lerp(s.base, SpecF0(s) + 0.2, s.metal);
            g.normal = h.N;
            g.geom = h.Ng;
            g.depth = h.t;
            g.id = h.inst + 1;
        }
        // --- Dielectric (glass / transparent plastic). A transmission under 1 (BrickIt, the trans-clear parts seen as
        // a slightly milky plastic): that share of the samples takes the glass path, the rest a matte diffuse bounce
        // of the base colour (the surface then reads as the HQ shows it: a tinted, translucent plastic).
        if (s.trans > 0.5 && s.trans < 0.999 && Rnd(rng) >= s.trans) { s.trans = 0; s.rough = max(s.rough, 0.7); s.coat = 0; }
        if (s.trans > 0.5) {
            float eta = h.front ? 1.0 / s.ior : s.ior;
            float3 H = s.rough > 0.02 ? SampleGGXHalf(h.N, V, Alpha(s.rough), Rnd2(rng)) : h.N;
            float cosI = saturate(dot(V, H));
            float Fr = FresnelDielectric(cosI, eta);
            float3 L;
            bool reflected = Rnd(rng) < Fr;
            if (!reflected) {
                L = refract(-V, H, eta);
                if (dot(L, L) < 1e-6) reflected = true;
            }
            // The glass absorbed by its thickness (F.glassDepth, BrickIt 24/11/2026): the ray reaches the inside of a
            // face after h.t in the glass; its colour is the base colour at the thickness glassDepth.
            if (!h.front && F.glassDepth > 0) thr *= pow(max(s.base, 1e-3), min(h.t / F.glassDepth, 8.0));
            if (reflected) {
                L = reflect(-V, H);
                if (dot(L, h.Ng) <= 0) break;
                o = OffsetRay(h.P, h.Ng);
            } else {
                if (dot(L, h.Ng) >= 0) break;
                o = OffsetRay(h.P, -h.Ng);
                if (h.front && F.glassDepth <= 0) thr *= s.base;
            }
            d = normalize(L);
            specPrev = true;
            viaGlass = true;
            if (reflected) mask = 0xFF;
            // Going through a pane, or staying inside it (total internal reflection), is not a bounce (BrickIt
            // 24/11/2026: a cab of two panes used the 4 bounces of the path before it reached anything: black glass).
            // The path goes on as it was: a camera ray still sees the background, the guides become those of what
            // is behind the glass. A reflection on the outside counts as before.
            if ((!reflected || !h.front) && glassFree < 32u) { ++glassFree; --bounce; }
            continue;
        }
        if (bounce == F.maxBounces) break;

        // --- Next-event estimation
        gEnvNee = bounce <= 1;
        envNeeDone = gEnvNee;
        radiance += Indirect(thr * DirectLight(s, h, V, false, rng), roughSeen);
        neeDone = true;
        viaGlass = false;
        if (s.rough > 0.3 || DiffuseWeight(s) > 0.5) roughSeen = true;

        // --- Sample the BSDF
        float NoV = dot(h.N, V);
        float pSpec = SpecularProbability(s, NoV);
        float3 L;
        float u = Rnd(rng);
        if (u >= pSpec && s.sss > 0 && Rnd(rng) < s.sss) {
            // Subsurface: enter, random walk, exit.
            float3 Fv = SpecFresnel(s, NoV);
            thr *= DiffuseWeight(s) * (1.0 - Fv) / (1.0 - pSpec);
            if (!RandomWalk(h, s, thr, rng)) break;
            Surf exitSurf = s;
            radiance += Indirect(thr * DirectLight(exitSurf, h, h.N, true, rng), true);   // the random walk is a rough bounce
            L = CosineHemisphere(h.N, Rnd2(rng));
            prevPdf = max(dot(h.N, L), 1e-4) / PI;
        } else {
            float pCoat = CoatProbability(s);
            glossyLast = false;
            if (Rnd(rng) < pCoat) {
                float3 H = SampleGGXHalf(h.N, V, Alpha(s.coatRough), Rnd2(rng));
                L = reflect(-V, H);
                glossyLast = s.coatRough < 0.2;
            } else if (u < pSpec) {
                float3 H = SampleGGXHalf(h.N, V, Alpha(s.rough), Rnd2(rng));
                L = reflect(-V, H);
                glossyLast = s.rough < 0.3;
            } else {
                L = CosineHemisphere(h.N, Rnd2(rng));
            }
            if (dot(L, h.Ng) <= 0 && (h.lift <= 0 || dot(L, h.N) <= 0)) break;
            float pdf;
            float3 f = EvalBSDF(s, h.N, V, L, pdf);
            if (pdf <= 0) break;
            thr *= f / pdf;
            prevPdf = pdf;
        }
        specPrev = false;
        o = OffsetRay(dot(L, h.Ng) <= 0 ? h.P + h.N * h.lift : h.P, h.Ng);
        d = L;
        mask = 0xFF;

        if (bounce >= 3) {
            float p = clamp(max(thr.x, max(thr.y, thr.z)), 0.05, 0.95);
            if (Rnd(rng) > p) break;
            thr /= p;
        }
    }
    return lerp(radiance, F.bgOverride, horizonK);
}

#ifndef VP3D_NO_MAIN   // the DDGI shaders include this file for its helpers
// Adaptive sampling: per pixel, the sum of the squared luminance of its samples (with the sum and the count of
// TEX_ACCUM, the variance of its mean)
RWTexture2D<float> gLumSq : register(u28);

// Estimated error of the pixel's mean: its standard error over the square root of its luminance (perceptual: the same
// absolute noise matters more in the dark). 0 for a pixel without samples.
float PixelError(int2 q) {
    q = clamp(q, int2(0, 0), int2(F.resolution) - 1);
    float4 a = gTex[SLOT_ACCUM][q];
    if (a.w < 2.0) return 1e9;
    float mean = Luminance(a.rgb) / a.w;
    float var = max(gLumSq[q] / a.w - mean * mean, 0.0);
    return sqrt(var / a.w) / sqrt(max(mean, 1e-3));
}

groupshared uint gsTileNeeds;   // adaptive sampling: a pixel of this 8 x 8 tile still needs samples

[numthreads(8, 8, 1)]
void main(uint3 tid : SV_DispatchThreadID) {
    // traceStride 4: a quarter-resolution dispatch, each thread traces one pixel of its 2 x 2 block, the block pixel
    // changing every frame (the accumulation keeps a sample count per pixel, the other pixels keep their history)
    uint2 px = tid.xy;
    if (F.traceStride == 4) { uint k = F.frameIndex & 3u; px = tid.xy * 2u + uint2((k == 1u || k == 2u) ? 1u : 0u, k >> 1); }
    const uint3 id = uint3(px, 0);
    const bool inside = id.x < F.resolution.x && id.y < F.resolution.y;
    // Adaptive sampling, per 8 x 8 tile (the GPU runs a tile as a whole: a tile skips only when all its pixels can):
    // after adaptMinSpp samples, a pixel needs more while its error is over adaptThreshold * sqrt(minSpp * n) / N
    // (n its samples, N the frame's): tightening with N as the noise of uniform sampling does, so no pixel stops for
    // good, and lower for a pixel that lags, so the samples go to each pixel in proportion to its noise. A skipped
    // tile keeps its accumulation and guides as they are.
    if (F.flags & FRAME_FLAG_ADAPTIVE) {
        if (all(tid.xy % 8u == 0u)) gsTileNeeds = 0u;
        GroupMemoryBarrierWithGroupSync();
        bool needs = false;
        if (inside) {
            const float n = F.sampleIndex == 0 ? 0.0 : gTex[SLOT_ACCUM][id.xy].w;
            needs = n < (float)F.adaptMinSpp;
            if (!needs) {
                const float N = max((float)F.sampleIndex, (float)F.adaptMinSpp);
                needs = PixelError(int2(id.xy)) >= F.adaptThreshold * sqrt((float)F.adaptMinSpp * n) / N;
            }
        }
        if (needs) InterlockedOr(gsTileNeeds, 1u);
        GroupMemoryBarrierWithGroupSync();
        if (gsTileNeeds == 0u) return;
    }
    if (!inside) return;
    uint rng = Hash(id.x + id.y * 65521u + Hash(F.frameIndex * 9781u + 1u));

    float3 sum = 0;
    float lumSq = 0;
    Guides gAcc = (Guides)0;
    float3 albedoSum = 0, normalSum = 0;
    float depthSum = 0;
    uint primaryId = 0;

    for (uint sIdx = 0; sIdx < F.samplesPerFrame; ++sIdx) {
        float2 jitter = (F.sampleIndex == 0 && sIdx == 0) ? float2(0.5, 0.5) : Rnd2(rng);
        if (F.jitterOn != 0u && sIdx == 0) jitter = float2(F.jitterX, F.jitterY);   // DLSS: its jitter sequence
        float2 uv = (float2(id.xy) + jitter) / float2(F.resolution);
        float2 ndc = float2(2.0 * uv.x - 1.0, 1.0 - 2.0 * uv.y);
        float3 org, dir;
        CameraRay(ndc, org, dir);
        if ((F.flags & FRAME_FLAG_DOF) && F.aperture > 0 && F.orthoHalfH <= 0) {
            float3 focal = org + dir * (F.focusDist / dot(dir, F.camFwd));
            float2 lens = ConcentricDisk(Rnd2(rng)) * F.aperture;
            org += F.camRight * lens.x + F.camUp * lens.y;
            dir = normalize(focal - org);
        }
        Guides g = (Guides)0;
        float3 L = TracePath(org, dir, rng, g);
        if (any(isnan(L)) || any(isinf(L))) L = 0;
        float lum = Luminance(L);
        if (lum > F.fireflyClamp) L *= F.fireflyClamp / lum;
        sum += L;
        lumSq += Luminance(L) * Luminance(L);
        albedoSum += g.albedo;
        normalSum += g.normal;
        depthSum += g.depth;
        if (sIdx == 0) primaryId = g.id;
    }

    float n = (float)F.samplesPerFrame;
    float4 acc = F.sampleIndex == 0 ? 0 : gTex[SLOT_ACCUM][id.xy];
    gTex[SLOT_ACCUM][id.xy] = acc + float4(sum, n);
    gLumSq[id.xy] = (F.sampleIndex == 0 ? 0.0 : gLumSq[id.xy]) + lumSq;

    // the guides are averaged over the samples of this pixel (its own count: adaptive sampling, trace stride)
    float prevN = acc.w;
    float4 alb = gTex[SLOT_ALBEDO][id.xy];
    float4 nd = gTex[SLOT_NORMAL][id.xy];
    if (F.sampleIndex == 0) {
        alb = float4(albedoSum / n, (float)primaryId);
        nd = float4(normalSum / n, depthSum / n);
    } else {
        float k = n / (prevN + n);
        alb.rgb = lerp(alb.rgb, albedoSum / n, k);
        nd = lerp(nd, float4(normalSum / n, depthSum / n), k);
    }
    gTex[SLOT_ALBEDO][id.xy] = alb;
    gTex[SLOT_NORMAL][id.xy] = nd;
}
#endif
