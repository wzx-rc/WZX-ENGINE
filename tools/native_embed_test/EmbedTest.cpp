// Test d'incrustation d'un rendu natif (D3D11, swapchain flip comme vp3d) dans la fenêtre Electron du Plasma Builder.
// Deux façons :
//   --mode child : fenêtre enfant de la fenêtre Electron, tout en bas des enfants, désactivée (la souris va à la page),
//                  visible à travers la zone transparente de la page ;
//   --mode under : fenêtre popup sans bordure placée juste derrière la fenêtre Electron et qui la suit.
// Commandes sur stdin (une par ligne) : rect x y w h (pixels physiques, coin client de la fenêtre Electron),
// click sx sy (écran), drag x0 y0 x1 y1 (écran, bouton gauche), quit.
#include <windows.h>
#include <shellapi.h>
#include <d3d11_1.h>
#include <dxgi1_2.h>
#include <wrl/client.h>
#include <cmath>
#include <cstdio>
#include <string>
#include <thread>
#include <atomic>
#include <mutex>
#include <vector>
#include <algorithm>
#include <cstdarg>

using Microsoft::WRL::ComPtr;

static HWND g_parent = nullptr, g_wnd = nullptr;
static bool g_under = false;
static RECT g_rect = {0, 0, 640, 480};   // dans le client du parent
static ComPtr<ID3D11Device> g_dev;
static ComPtr<ID3D11DeviceContext1> g_ctx;
static ComPtr<IDXGISwapChain1> g_sc;
static ComPtr<ID3D11RenderTargetView> g_rtv;
static UINT g_w = 0, g_h = 0;
static const UINT WM_APP_CMD = WM_APP + 1;
static std::mutex g_cmdMx;
static std::vector<std::string> g_cmds;

static void log(const char* fmt, ...) {
    char b[512]; va_list a; va_start(a, fmt); vsnprintf(b, sizeof b, fmt, a); va_end(a);
    fprintf(stdout, "%s\n", b); fflush(stdout);
}

static void place() {
    int w = std::max<int>(1, g_rect.right - g_rect.left), h = std::max<int>(1, g_rect.bottom - g_rect.top);
    if (!g_under) {
        SetWindowPos(g_wnd, HWND_BOTTOM, g_rect.left, g_rect.top, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW);
        return;
    }
    if (IsIconic(g_parent) || !IsWindowVisible(g_parent)) { ShowWindow(g_wnd, SW_HIDE); return; }
    POINT o = {g_rect.left, g_rect.top};
    ClientToScreen(g_parent, &o);
    SetWindowPos(g_wnd, g_parent, o.x, o.y, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW);
}

static void resizeSwap() {
    RECT c; GetClientRect(g_wnd, &c);
    UINT w = std::max<LONG>(1, c.right), h = std::max<LONG>(1, c.bottom);
    if (w == g_w && h == g_h && g_rtv) return;
    g_rtv.Reset();
    g_sc->ResizeBuffers(2, w, h, DXGI_FORMAT_B8G8R8A8_UNORM, 0);
    ComPtr<ID3D11Texture2D> bb;
    g_sc->GetBuffer(0, IID_PPV_ARGS(&bb));
    g_dev->CreateRenderTargetView(bb.Get(), nullptr, &g_rtv);
    g_w = w; g_h = h;
}

static void sendMouse(DWORD flags) { INPUT in = {}; in.type = INPUT_MOUSE; in.mi.dwFlags = flags; SendInput(1, &in, sizeof in); }

static void runCmd(const std::string& c) {
    int a, b, d, e;
    if (sscanf(c.c_str(), "rect %d %d %d %d", &a, &b, &d, &e) == 4) { g_rect = {a, b, a + d, b + e}; place(); return; }
    if (sscanf(c.c_str(), "click %d %d", &a, &b) == 2) {
        SetCursorPos(a, b); Sleep(30); sendMouse(MOUSEEVENTF_LEFTDOWN); Sleep(30); sendMouse(MOUSEEVENTF_LEFTUP);
        POINT p = {a, b}; HWND h = WindowFromPoint(p); char cls[128] = {}; GetClassNameA(h, cls, sizeof cls);
        log("clicked %d %d windowFromPoint=%p class=%s ours=%d", a, b, (void*)h, cls, h == g_wnd);
        return;
    }
    if (sscanf(c.c_str(), "drag %d %d %d %d", &a, &b, &d, &e) == 4) {
        SetCursorPos(a, b); Sleep(50); sendMouse(MOUSEEVENTF_LEFTDOWN); Sleep(80);
        for (int i = 1; i <= 20; ++i) { SetCursorPos(a + (d - a) * i / 20, b + (e - b) * i / 20); Sleep(15); }
        Sleep(50); sendMouse(MOUSEEVENTF_LEFTUP);
        log("dragged %d %d -> %d %d", a, b, d, e);
        return;
    }
    if (c == "quit") PostQuitMessage(0);
}

static void CALLBACK onWinEvent(HWINEVENTHOOK, DWORD ev, HWND hwnd, LONG obj, LONG, DWORD, DWORD) {
    if (!g_under) return;
    if (ev == EVENT_OBJECT_LOCATIONCHANGE && (hwnd != g_parent || obj != OBJID_WINDOW)) return;
    place();
}

static LRESULT CALLBACK wndProc(HWND h, UINT m, WPARAM w, LPARAM l) {
    switch (m) {
    case WM_NCHITTEST: return HTTRANSPARENT;
    case WM_APP_CMD: {
        std::vector<std::string> cs; { std::lock_guard<std::mutex> lk(g_cmdMx); cs.swap(g_cmds); }
        for (auto& c : cs) runCmd(c);
        return 0;
    }
    case WM_DESTROY: PostQuitMessage(0); return 0;
    }
    return DefWindowProcW(h, m, w, l);
}

int WINAPI wWinMain(HINSTANCE inst, HINSTANCE, PWSTR, int) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    int argc = 0; LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    for (int i = 1; i + 1 < argc; ++i) {
        if (!wcscmp(argv[i], L"--parent")) g_parent = (HWND)(uintptr_t)_wcstoui64(argv[++i], nullptr, 10);
        else if (!wcscmp(argv[i], L"--mode")) g_under = !wcscmp(argv[++i], L"under");
    }
    if (!IsWindow(g_parent)) { log("error parent window invalid"); return 1; }
    WNDCLASSW wc = {}; wc.lpfnWndProc = wndProc; wc.hInstance = inst; wc.lpszClassName = L"PlasmaEmbedTest";
    wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
    RegisterClassW(&wc);
    if (g_under)
        g_wnd = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, wc.lpszClassName, L"", WS_POPUP | WS_DISABLED,
                                0, 0, 640, 480, nullptr, nullptr, inst, nullptr);
    else
        g_wnd = CreateWindowExW(WS_EX_NOPARENTNOTIFY, wc.lpszClassName, L"", WS_CHILD | WS_DISABLED | WS_CLIPSIBLINGS,
                                0, 0, 640, 480, g_parent, nullptr, inst, nullptr);
    if (!g_wnd) { log("error CreateWindowEx %lu", GetLastError()); return 1; }

    D3D_FEATURE_LEVEL fl = D3D_FEATURE_LEVEL_11_0;
    ComPtr<ID3D11DeviceContext> ctx;
    if (FAILED(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, &fl, 1,
                                 D3D11_SDK_VERSION, &g_dev, nullptr, &ctx))) { log("error D3D11CreateDevice"); return 1; }
    ctx.As(&g_ctx);
    ComPtr<IDXGIDevice> dd; g_dev.As(&dd);
    ComPtr<IDXGIAdapter> ad; dd->GetAdapter(&ad);
    ComPtr<IDXGIFactory2> f; ad->GetParent(IID_PPV_ARGS(&f));
    DXGI_SWAP_CHAIN_DESC1 sd = {};
    sd.Width = 640; sd.Height = 480; sd.Format = DXGI_FORMAT_B8G8R8A8_UNORM; sd.SampleDesc.Count = 1;
    sd.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT; sd.BufferCount = 2; sd.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
    if (FAILED(f->CreateSwapChainForHwnd(g_dev.Get(), g_wnd, &sd, nullptr, nullptr, &g_sc))) { log("error CreateSwapChainForHwnd"); return 1; }
    f->MakeWindowAssociation(g_wnd, DXGI_MWA_NO_ALT_ENTER);

    DWORD pid = 0; GetWindowThreadProcessId(g_parent, &pid);
    if (g_under) {
        SetWinEventHook(EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE, nullptr, onWinEvent, pid, 0, WINEVENT_OUTOFCONTEXT);
        SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, nullptr, onWinEvent, 0, 0, WINEVENT_OUTOFCONTEXT);
        SetWinEventHook(EVENT_OBJECT_REORDER, EVENT_OBJECT_REORDER, nullptr, onWinEvent, pid, 0, WINEVENT_OUTOFCONTEXT);
        SetWinEventHook(EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND, nullptr, onWinEvent, pid, 0, WINEVENT_OUTOFCONTEXT);
    }
    place();
    log("ready mode=%s hwnd=%p", g_under ? "under" : "child", (void*)g_wnd);

    std::thread([] {
        char line[512];
        while (fgets(line, sizeof line, stdin)) {
            std::string s(line); while (!s.empty() && (s.back() == '\n' || s.back() == '\r')) s.pop_back();
            { std::lock_guard<std::mutex> lk(g_cmdMx); g_cmds.push_back(s); }
            PostMessageW(g_wnd, WM_APP_CMD, 0, 0);
        }
        PostMessageW(g_wnd, WM_CLOSE, 0, 0);   // Electron fermé : on part aussi
    }).detach();

    LARGE_INTEGER f0, t0; QueryPerformanceFrequency(&f0); QueryPerformanceCounter(&t0);
    MSG msg = {};
    for (;;) {
        while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
            if (msg.message == WM_QUIT) return 0;
            TranslateMessage(&msg); DispatchMessageW(&msg);
        }
        if (!IsWindow(g_parent)) return 0;
        resizeSwap();
        LARGE_INTEGER t; QueryPerformanceCounter(&t);
        float s = (float)((t.QuadPart - t0.QuadPart) / (double)f0.QuadPart);
        // fond bleu-violet animé, damier, et un carré orange qui tourne : on voit tout de suite si la vue est vivante
        float bg[4] = {0.10f + 0.08f * std::sin(s), 0.12f, 0.30f + 0.1f * std::cos(s * 0.7f), 1.0f};
        g_ctx->ClearView(g_rtv.Get(), bg, nullptr, 0);
        float chk[4] = {0.2f, 0.22f, 0.35f, 1.0f};
        for (UINT y = 0; y < g_h; y += 64)
            for (UINT x = ((y / 64) % 2) * 64; x < g_w; x += 128) { D3D11_RECT r = {(LONG)x, (LONG)y, (LONG)x + 64, (LONG)y + 64}; g_ctx->ClearView(g_rtv.Get(), chk, &r, 1); }
        float or_[4] = {1.0f, 0.45f, 0.1f, 1.0f};
        LONG cx = (LONG)(g_w / 2 + std::cos(s * 1.5f) * g_w * 0.3f), cy = (LONG)(g_h / 2 + std::sin(s * 1.5f) * g_h * 0.3f);
        D3D11_RECT r = {cx - 40, cy - 40, cx + 40, cy + 40};
        g_ctx->ClearView(g_rtv.Get(), or_, &r, 1);
        g_sc->Present(1, 0);
    }
}
