// PlasmaView : le viewport natif du Plasma Builder (app Electron, Windows), rendu par vp3d (DirectX 12 + DXR).
//
// La fenêtre est dessinée SOUS la page du Builder : la page est transparente au-dessus du viewport, three.js n'y
// dessine plus que les aides (gizmo, contrôleurs, pastilles, grille) et garde la sélection à la souris. Notre fenêtre
// est désactivée et transparente au clic : la souris va toujours à la page.
//   --mode child : fenêtre enfant de la fenêtre Electron, en bas des enfants (la page transparente la laisse voir) ;
//   --mode under : popup sans bordure placée juste derrière la fenêtre Electron, qui la suit.
// La page envoie la scène (maillages, matériaux, textures, objets, caméra, réglages) par l'entrée standard, en
// messages binaires : [u32 taille de l'en-tête JSON][u32 taille des données][JSON][données]. Les réponses (prêt,
// statistiques, erreurs) partent sur la sortie standard, une ligne JSON par événement.
//
// PlasmaView.exe --parent HWND [--mode child|under] [--shaders dossier]
// PlasmaView.exe --test [--quality rt|hq|pt] [--hdri fichier] [--shot fichier.png --frames N]   (fenêtre seule)
#include "PlasmaScene.h"
#include "app/Json.h"
#include "vp3d/Renderer.h"
#include <shellapi.h>
#include <wincodec.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

using namespace vp3d;
using app::Json;

namespace {

// ------------------------------------------------------------------------------------------------ messages
struct Message {
    Json head;
    std::vector<uint8_t> data;
    std::shared_ptr<Texture> tex;        // "texture" : image décodée par le fil de lecture
    std::shared_ptr<EnvImage> env;       // "_env" : HDRI chargé par un fil de travail
};

std::mutex g_qMx;
std::deque<Message> g_queue;
HANDLE g_wake = nullptr;                 // signalé quand un message arrive
HWND g_wnd = nullptr;
std::mutex g_outMx;
HANDLE g_out = INVALID_HANDLE_VALUE;
bool g_ipc = false;                      // lancé par l'app (sinon --test : pas de canal)

void push(Message&& m) {
    { std::lock_guard<std::mutex> lk(g_qMx); g_queue.push_back(std::move(m)); }
    SetEvent(g_wake);
}

Json jstr(const std::string& s) { Json j; j.type = Json::String; j.s = s; return j; }

void emit(const std::string& json) {
    if (!g_ipc) { OutputDebugStringA((json + "\n").c_str()); return; }
    std::lock_guard<std::mutex> lk(g_outMx);
    std::string line = json + "\n";
    DWORD w = 0;
    WriteFile(g_out, line.data(), (DWORD)line.size(), &w, nullptr);
}
void emitError(const std::string& msg) { emit("{\"ev\":\"error\",\"msg\":\"" + app::jsonEscape(msg) + "\"}"); }

std::string utf8(const std::wstring& w) {
    if (w.empty()) return {};
    int n = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), nullptr, 0, nullptr, nullptr);
    std::string s(n, '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), s.data(), n, nullptr, nullptr);
    return s;
}
std::wstring wide(const std::string& s) {
    if (s.empty()) return {};
    int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), nullptr, 0);
    std::wstring w(n, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), w.data(), n);
    return w;
}

// Image encodée (jpg, png...) -> RGBA8, réduite à maxSize de côté au plus (WIC).
bool decodeImage(const uint8_t* p, size_t n, Texture& t, uint32_t maxSize, std::string& err) {
    ComPtr<IWICImagingFactory> f;
    if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&f)))) { err = "WIC indisponible"; return false; }
    ComPtr<IWICStream> s;
    f->CreateStream(&s);
    if (FAILED(s->InitializeFromMemory(const_cast<BYTE*>(p), (DWORD)n))) { err = "image vide"; return false; }
    ComPtr<IWICBitmapDecoder> d;
    if (FAILED(f->CreateDecoderFromStream(s.Get(), nullptr, WICDecodeMetadataCacheOnDemand, &d))) { err = "format d'image inconnu"; return false; }
    ComPtr<IWICBitmapFrameDecode> fr;
    if (FAILED(d->GetFrame(0, &fr))) { err = "image illisible"; return false; }
    UINT w = 0, h = 0;
    fr->GetSize(&w, &h);
    ComPtr<IWICBitmapSource> src = fr;
    if (std::max(w, h) > maxSize) {
        const double k = (double)maxSize / std::max(w, h);
        UINT nw = std::max(1u, (UINT)std::lround(w * k)), nh = std::max(1u, (UINT)std::lround(h * k));
        ComPtr<IWICBitmapScaler> sc;
        f->CreateBitmapScaler(&sc);
        if (SUCCEEDED(sc->Initialize(fr.Get(), nw, nh, WICBitmapInterpolationModeFant))) { src = sc; w = nw; h = nh; }
    }
    ComPtr<IWICFormatConverter> cv;
    f->CreateFormatConverter(&cv);
    if (FAILED(cv->Initialize(src.Get(), GUID_WICPixelFormat32bppRGBA, WICBitmapDitherTypeNone, nullptr, 0, WICBitmapPaletteTypeCustom))) { err = "conversion RGBA"; return false; }
    t.width = w;
    t.height = h;
    t.rgba.resize((size_t)w * h * 4);
    if (FAILED(cv->CopyPixels(nullptr, w * 4, (UINT)t.rgba.size(), t.rgba.data()))) { err = "lecture des pixels"; return false; }
    return true;
}

bool savePng(const std::wstring& path, std::vector<uint8_t> rgba, uint32_t w, uint32_t h) {
    for (size_t i = 3; i < rgba.size(); i += 4) rgba[i] = 255;
    ComPtr<IWICImagingFactory> f;
    if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&f)))) return false;
    ComPtr<IWICStream> st;
    f->CreateStream(&st);
    if (FAILED(st->InitializeFromFilename(path.c_str(), GENERIC_WRITE))) return false;
    ComPtr<IWICBitmapEncoder> enc;
    f->CreateEncoder(GUID_ContainerFormatPng, nullptr, &enc);
    enc->Initialize(st.Get(), WICBitmapEncoderNoCache);
    ComPtr<IWICBitmapFrameEncode> fr;
    ComPtr<IPropertyBag2> props;
    enc->CreateNewFrame(&fr, &props);
    fr->Initialize(props.Get());
    fr->SetSize(w, h);
    WICPixelFormatGUID fmt = GUID_WICPixelFormat32bppRGBA;
    fr->SetPixelFormat(&fmt);
    if (fmt != GUID_WICPixelFormat32bppRGBA)
        for (size_t i = 0; i + 3 < rgba.size(); i += 4) std::swap(rgba[i], rgba[i + 2]);
    fr->WritePixels(h, w * 4, (UINT)rgba.size(), rgba.data());
    fr->Commit();
    enc->Commit();
    return true;
}

bool readAll(HANDLE h, void* dst, size_t n) {
    uint8_t* p = (uint8_t*)dst;
    while (n) {
        DWORD r = 0;
        if (!ReadFile(h, p, (DWORD)std::min<size_t>(n, 1u << 22), &r, nullptr) || r == 0) return false;
        p += r;
        n -= r;
    }
    return true;
}

// Fil de lecture de l'entrée standard : messages de la page (les images sont décodées ici, hors du fil de rendu).
void readerThread() {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
    for (;;) {
        uint32_t hdr[2];
        if (!readAll(in, hdr, 8)) break;
        if (hdr[0] > (64u << 20) || hdr[1] > (1024u << 20)) { emitError("message trop grand"); break; }
        std::string text(hdr[0], '\0');
        if (!readAll(in, text.data(), hdr[0])) break;
        Message m;
        m.data.resize(hdr[1]);
        if (hdr[1] && !readAll(in, m.data.data(), hdr[1])) break;
        if (!Json::parse(text, m.head) || m.head.type != Json::Object) { emitError("en-tête illisible"); continue; }
        if (m.head["cmd"].str() == "texture") {
            // image encodée (jpg, png : décodée par WIC) ou pixels RGBA8 bruts (raw, w, h) ; flipY comme three.js
            // (la première ligne de l'image est alors en bas : v = 0 en bas de l'image)
            auto t = std::make_shared<Texture>();
            t->name = m.head["id"].str();
            std::string err;
            bool ok = false;
            if (m.head["raw"].type == Json::Bool && m.head["raw"].b) {
                const uint32_t w = (uint32_t)m.head["w"].num(), h = (uint32_t)m.head["h"].num();
                ok = w && h && m.data.size() >= (size_t)w * h * 4;
                if (ok) { t->width = w; t->height = h; t->rgba.assign(m.data.begin(), m.data.begin() + (size_t)w * h * 4); }
                else err = "pixels incomplets";
            } else {
                ok = decodeImage(m.data.data(), m.data.size(), *t, (uint32_t)m.head["max"].num(4096), err);
            }
            if (ok && m.head["flipY"].type == Json::Bool && m.head["flipY"].b) {
                const size_t row = (size_t)t->width * 4;
                std::vector<uint8_t> tmp(row);
                for (uint32_t y = 0; y < t->height / 2; ++y) {
                    uint8_t* a = t->rgba.data() + y * row;
                    uint8_t* b = t->rgba.data() + (t->height - 1 - y) * row;
                    std::memcpy(tmp.data(), a, row);
                    std::memcpy(a, b, row);
                    std::memcpy(b, tmp.data(), row);
                }
            }
            if (ok) m.tex = t;
            else emitError("texture " + t->name + " : " + err);
            m.data.clear();
            m.data.shrink_to_fit();
        }
        push(std::move(m));
    }
    Message q;
    q.head.type = Json::Object;
    q.head.o["cmd"] = jstr("quit");   // l'app est fermée (ou a coupé le canal) : on part aussi
    push(std::move(q));
}

// ------------------------------------------------------------------------------------------------ fenêtre
struct Options {
    HWND parent = nullptr;
    bool under = false;
    bool test = false;
    std::wstring shaders, hdri, shot;
    std::string quality = "rt";
    int frames = 64;
};

struct View {
    Options opt;
    HWND wnd = nullptr;
    RECT rect = {0, 0, 1280, 720};       // dans le client de la fenêtre Electron (pixels physiques)
    bool shown = true;
    bool parentShown = true;
};
View g_view;

void place() {
    View& v = g_view;
    if (!v.wnd) return;
    const int w = std::max<int>(1, v.rect.right - v.rect.left), h = std::max<int>(1, v.rect.bottom - v.rect.top);
    const bool visible = v.shown && v.rect.right - v.rect.left > 1 && v.rect.bottom - v.rect.top > 1;
    if (v.opt.test) return;
    if (!v.opt.under) {
        SetWindowPos(v.wnd, HWND_BOTTOM, v.rect.left, v.rect.top, w, h, SWP_NOACTIVATE | (visible ? SWP_SHOWWINDOW : SWP_HIDEWINDOW));
        return;
    }
    if (!visible || IsIconic(v.opt.parent) || !IsWindowVisible(v.opt.parent)) { ShowWindow(v.wnd, SW_HIDE); return; }
    POINT o = {v.rect.left, v.rect.top};
    ClientToScreen(v.opt.parent, &o);
    SetWindowPos(v.wnd, v.opt.parent, o.x, o.y, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW);   // juste derrière Electron
}

void CALLBACK onWinEvent(HWINEVENTHOOK, DWORD ev, HWND hwnd, LONG obj, LONG, DWORD, DWORD) {
    if (!g_view.opt.under) return;
    if (ev == EVENT_OBJECT_LOCATIONCHANGE && (hwnd != g_view.opt.parent || obj != OBJID_WINDOW)) return;
    place();
}

LRESULT CALLBACK wndProc(HWND h, UINT m, WPARAM w, LPARAM l) {
    switch (m) {
    case WM_NCHITTEST:
        if (!g_view.opt.test) return HTTRANSPARENT;   // la souris est pour la page
        break;
    case WM_MOUSEACTIVATE: return MA_NOACTIVATE;
    case WM_ERASEBKGND: return 1;
    case WM_CLOSE: DestroyWindow(h); return 0;
    case WM_DESTROY: PostQuitMessage(0); return 0;
    }
    return DefWindowProcW(h, m, w, l);
}

bool createWindow(HINSTANCE inst) {
    View& v = g_view;
    WNDCLASSW wc = {};
    wc.lpfnWndProc = wndProc;
    wc.hInstance = inst;
    wc.lpszClassName = L"PlasmaView";
    wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
    wc.hbrBackground = nullptr;
    RegisterClassW(&wc);
    if (v.opt.test) {
        RECT r = {0, 0, 1280, 720};
        AdjustWindowRect(&r, WS_OVERLAPPEDWINDOW, FALSE);
        v.wnd = CreateWindowExW(0, wc.lpszClassName, L"PlasmaView (test)", WS_OVERLAPPEDWINDOW | WS_VISIBLE, CW_USEDEFAULT, CW_USEDEFAULT,
                                r.right - r.left, r.bottom - r.top, nullptr, nullptr, inst, nullptr);
    } else if (v.opt.under) {
        v.wnd = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, wc.lpszClassName, L"", WS_POPUP | WS_DISABLED,
                                0, 0, 640, 480, nullptr, nullptr, inst, nullptr);
    } else {
        v.wnd = CreateWindowExW(WS_EX_NOPARENTNOTIFY, wc.lpszClassName, L"", WS_CHILD | WS_DISABLED | WS_CLIPSIBLINGS,
                                0, 0, 640, 480, v.opt.parent, nullptr, inst, nullptr);
    }
    if (!v.wnd) return false;
    g_wnd = v.wnd;
    if (v.opt.under) {
        DWORD pid = 0;
        GetWindowThreadProcessId(v.opt.parent, &pid);
        SetWinEventHook(EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE, nullptr, onWinEvent, pid, 0, WINEVENT_OUTOFCONTEXT);
        SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, nullptr, onWinEvent, 0, 0, WINEVENT_OUTOFCONTEXT);
        SetWinEventHook(EVENT_OBJECT_REORDER, EVENT_OBJECT_REORDER, nullptr, onWinEvent, pid, 0, WINEVENT_OUTOFCONTEXT);
        SetWinEventHook(EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND, nullptr, onWinEvent, pid, 0, WINEVENT_OUTOFCONTEXT);
    }
    place();
    return true;
}

Options parseArgs() {
    Options o;
    int argc = 0;
    LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    for (int i = 1; i < argc; ++i) {
        std::wstring a = argv[i];
        auto next = [&]() -> std::wstring { return i + 1 < argc ? argv[++i] : L""; };
        if (a == L"--parent") o.parent = (HWND)(uintptr_t)_wcstoui64(next().c_str(), nullptr, 10);
        else if (a == L"--mode") o.under = next() == L"under";
        else if (a == L"--shaders") o.shaders = next();
        else if (a == L"--test") o.test = true;
        else if (a == L"--hdri") o.hdri = next();
        else if (a == L"--shot") o.shot = next();
        else if (a == L"--frames") o.frames = _wtoi(next().c_str());
        else if (a == L"--quality") o.quality = utf8(next());
    }
    LocalFree(argv);
    return o;
}

std::wstring exeDir() {
    wchar_t p[MAX_PATH];
    GetModuleFileNameW(nullptr, p, MAX_PATH);
    std::wstring s = p;
    return s.substr(0, s.find_last_of(L"\\/"));
}

// HDRI chargé hors du fil de rendu ; le résultat revient par la file ("_env").
void loadHdriAsync(const std::string& path, bool sky, uint32_t token) {
    std::thread([path, sky, token] {
        CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        auto img = std::make_shared<EnvImage>();
        std::string err;
        bool ok = true;
        if (sky) makeProceduralSky(*img);
        else ok = loadEnvImage(wide(path), *img, &err, 4096);
        Message m;
        m.head.type = Json::Object;
        m.head.o["cmd"] = jstr("_env");
        Json t; t.type = Json::Number; t.n = token;
        m.head.o["token"] = t;
        if (ok) m.env = img;
        else m.head.o["error"] = jstr(err.empty() ? "HDRI illisible" : err);
        push(std::move(m));
        CoUninitialize();
    }).detach();
}

} // namespace

int WINAPI wWinMain(HINSTANCE inst, HINSTANCE, PWSTR, int) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    View& v = g_view;
    v.opt = parseArgs();
    g_ipc = !v.opt.test;
    g_out = GetStdHandle(STD_OUTPUT_HANDLE);
    if (!v.opt.test && !IsWindow(v.opt.parent)) { emitError("fenêtre parente invalide"); return 1; }
    g_wake = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    if (!createWindow(inst)) { emitError("CreateWindowEx a échoué (" + std::to_string(GetLastError()) + ")"); return 1; }

    Renderer r;
    std::string err;
    RECT cr;
    GetClientRect(v.wnd, &cr);
    const std::wstring shaders = v.opt.shaders.empty() ? exeDir() + L"\\shaders" : v.opt.shaders;
    if (!r.init(v.wnd, std::max<LONG>(1, cr.right), std::max<LONG>(1, cr.bottom), shaders, &err)) {
        emitError("moteur : " + err);
        if (v.opt.test) MessageBoxA(nullptr, err.c_str(), "PlasmaView", MB_ICONERROR);
        return 1;
    }
    // transition du back buffer vers PRESENT après le rendu (le moteur le laisse en RENDER_TARGET pour une UI)
    ComPtr<ID3D12CommandAllocator> alloc;
    ComPtr<ID3D12GraphicsCommandList> cmd;
    r.device()->CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_DIRECT, IID_PPV_ARGS(&alloc));
    r.device()->CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_DIRECT, alloc.Get(), nullptr, IID_PPV_ARGS(&cmd));
    cmd->Close();

    plasma::PlasmaScene ps;
    if (v.opt.test) {
        ps.buildTestScene();
        plasma::ViewSettings s = ps.settings();
        s.quality = v.opt.quality;
        s.lookdevBalls = true;
        s.ground = "cyclo";
        ps.setSettings(s);
    }
    uint32_t hdriToken = 1;
    if (v.opt.test) loadHdriAsync(utf8(v.opt.hdri), v.opt.hdri.empty(), hdriToken);
    emit("{\"ev\":\"ready\",\"adapter\":\"" + app::jsonEscape(r.adapterName()) + "\",\"oidn\":" + (Renderer::oidnAvailable() ? "true" : "false") +
         ",\"dlss\":" + (Renderer::dlssAvailable() ? "true" : "false") + "}");

    if (g_ipc) std::thread(readerThread).detach();

    int framesLeft = 2;           // images encore à rendre (temps réel : quelques-unes après un changement)
    int frame = 0;
    std::wstring shotPath = v.opt.shot;
    int shotAt = v.opt.shot.empty() ? -1 : v.opt.frames;
    auto lastStats = std::chrono::steady_clock::now();
    auto lastFrame = lastStats;
    float fps = 0;
    bool quit = false;
    while (!quit) {
        MSG msg;
        while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
            if (msg.message == WM_QUIT) quit = true;
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if (quit) break;
        if (!v.opt.test && !IsWindow(v.opt.parent)) break;

        // messages de la page
        std::deque<Message> batch;
        { std::lock_guard<std::mutex> lk(g_qMx); batch.swap(g_queue); }
        for (Message& m : batch) {
            const std::string c = m.head["cmd"].str();
            if (c == "quit") { quit = true; break; }
            if (c == "rect") {
                v.rect = {(LONG)m.head["x"].num(), (LONG)m.head["y"].num(), (LONG)(m.head["x"].num() + m.head["w"].num()),
                          (LONG)(m.head["y"].num() + m.head["h"].num())};
                place();
            } else if (c == "show") {
                v.shown = m.head["on"].type != Json::Bool || m.head["on"].b;
                place();
            } else if (c == "hdri") {
                ++hdriToken;
                loadHdriAsync(m.head["path"].str(), m.head["sky"].type == Json::Bool && m.head["sky"].b, hdriToken);
            } else if (c == "_env") {
                if ((uint32_t)m.head["token"].num() != hdriToken) continue;   // un autre HDRI a été demandé depuis
                if (m.env) {
                    ps.setEnvironment(m.env);
                    emit("{\"ev\":\"hdri\",\"ok\":true,\"name\":\"" + app::jsonEscape(m.env->name) + "\",\"w\":" + std::to_string(m.env->width) +
                         ",\"rotation\":" + std::to_string(ps.suggestedRotation()) + "}");
                } else {
                    emit("{\"ev\":\"hdri\",\"ok\":false,\"error\":\"" + app::jsonEscape(m.head["error"].str()) + "\"}");
                }
            } else if (c == "shot") {
                shotPath = wide(m.head["path"].str());
                shotAt = frame + std::max(1, (int)m.head["frames"].num(1));
            } else {
                std::string e = ps.apply(m.head, m.data, m.tex, r);
                if (!e.empty()) emitError(c + " : " + e);
            }
            framesLeft = std::max(framesLeft, ps.settleFrames());
        }
        if (quit) break;

        GetClientRect(v.wnd, &cr);
        const uint32_t W = (uint32_t)std::max<LONG>(1, cr.right), H = (uint32_t)std::max<LONG>(1, cr.bottom);
        const bool visible = IsWindowVisible(v.wnd) && cr.right > 1 && cr.bottom > 1;
        if (visible && (W != r.width() || H != r.height())) {
            r.waitIdle();
            r.resize(W, H);
            framesLeft = std::max(framesLeft, ps.settleFrames());
            r.resetAccumulation();
        }
        const bool accumulating = ps.progressive() && !r.converged(ps.renderSettings());
        if (!visible || (framesLeft <= 0 && !accumulating && shotAt < 0)) {
            MsgWaitForMultipleObjects(1, &g_wake, FALSE, 100, QS_ALLINPUT);
            continue;
        }

        ps.prepareFrame(r, W, H);
        r.render(ps.scene(), ps.renderSettings(), ViewRect{0, 0, (int)W, (int)H}, ps.selectedObject());
        alloc->Reset();
        cmd->Reset(alloc.Get(), nullptr);
        D3D12_RESOURCE_BARRIER b = {};
        b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
        b.Transition.pResource = r.backBuffer(r.backBufferIndex());
        b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
        b.Transition.StateBefore = D3D12_RESOURCE_STATE_RENDER_TARGET;
        b.Transition.StateAfter = D3D12_RESOURCE_STATE_PRESENT;
        cmd->ResourceBarrier(1, &b);
        cmd->Close();
        ID3D12CommandList* lists[] = {cmd.Get()};
        r.queue()->ExecuteCommandLists(1, lists);
        ++frame;
        if (shotAt >= 0 && frame >= shotAt) {
            std::vector<uint8_t> img;
            uint32_t iw = 0, ih = 0;
            if (r.readViewport(img, iw, ih) && savePng(shotPath, img, iw, ih))
                emit("{\"ev\":\"shot\",\"path\":\"" + app::jsonEscape(utf8(shotPath)) + "\"}");
            shotAt = -1;
            if (v.opt.test) quit = true;
        }
        r.present(true);
        if (framesLeft > 0) --framesLeft;

        auto now = std::chrono::steady_clock::now();
        const float dt = std::chrono::duration<float>(now - lastFrame).count();
        lastFrame = now;
        if (dt > 0) fps = fps <= 0 ? 1.0f / dt : fps * 0.9f + 0.1f / dt;
        if (std::chrono::duration<float>(now - lastStats).count() > 0.25f) {
            lastStats = now;
            char b2[256];
            snprintf(b2, sizeof b2, "{\"ev\":\"stats\",\"fps\":%.1f,\"gpu\":%.2f,\"spp\":%u,\"max\":%d,\"tris\":%llu,\"dlss\":%s,\"oidn\":%u}", fps,
                     r.gpuFrameMs(), r.sampleCount(), ps.renderSettings().maxSamples, (unsigned long long)ps.scene().triangleCount(),
                     r.dlssActive() ? "true" : "false", r.oidnSamples());
            emit(b2);
        }
    }
    r.waitIdle();
    r.shutdown();
    return 0;
}
