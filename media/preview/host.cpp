#include <cstdio>
#include <dlfcn.h>
#include <emscripten/emscripten.h>
#include <huxerui/app.h>

namespace {
using namespace huxerui;
using Entry = View (*)();

State<int> revision;
Entry current = nullptr;
Entry candidate = nullptr;
int loaded = 0;
int composed = -1;
int pending = 0;

View ComposePreviewRoot(Entry original) {
  revision = UseState(0);
  const auto version = revision.Get();
  auto view = current ? current() : original ? original() : Text("Loading preview…");
  composed = version;
  return view;
}

#ifndef HUXERUI_PREVIEW_APPLICATION
View Root() { return ComposePreviewRoot(nullptr); }
const Application application{Root};
#endif
}

#ifdef HUXERUI_PREVIEW_APPLICATION
huxerui::View HuxerUIPreviewApplicationRoot(huxerui::RootFactory original) {
  return ComposePreviewRoot(original);
}
#endif

extern "C" EMSCRIPTEN_KEEPALIVE int preview_loaded() { return loaded; }
extern "C" EMSCRIPTEN_KEEPALIVE int preview_composed() { return composed; }

extern "C" EMSCRIPTEN_KEEPALIVE void preview_load(int version) {
  pending = version;
  loaded = 0;
  candidate = nullptr;
  char file[48];
  std::snprintf(file, sizeof(file), "patch-%d.wasm", version);
  // Old modules can still own callbacks or state slots. The session retains
  // their handles until the Webview discards this entire Main instance.
  emscripten_dlopen(file, RTLD_NOW | RTLD_LOCAL | RTLD_NODELETE, nullptr,
    [](void*, void* module) {
      candidate = reinterpret_cast<Entry>(dlsym(module, "__huxerui_preview_entry"));
      if (!candidate) std::fprintf(stderr, "%s\n", dlerror());
      loaded = candidate ? pending : -pending;
    },
    [](void*) {
      std::fprintf(stderr, "%s\n", dlerror());
      loaded = -pending;
    });
}

extern "C" EMSCRIPTEN_KEEPALIVE bool preview_commit(int version) {
  if (loaded != version || !candidate) return false;
  current = candidate;
  candidate = nullptr;
  revision = version;
  return true;
}
