#include <cstdio>
#include <dlfcn.h>
#include <emscripten/emscripten.h>
#include <huxerui/app.h>

namespace {
using namespace huxerui;
using Entry = View (*)();
Entry currentEntry = nullptr;
State<int> revision;
int requested = 0;
int composed = -1;

View Root() {
  revision = UseState(0);
  int version = revision.Get();
  auto view = currentEntry ? currentEntry() : Text("Waiting");
  composed = version;
  return view;
}
const Application application{Root};
}

extern "C" EMSCRIPTEN_KEEPALIVE int probe_composed() { return composed; }

#ifndef HUXERUI_STATIC_CONTROL
extern "C" EMSCRIPTEN_KEEPALIVE void probe_load(int version) {
  requested = version;
  const char* path = version == 1 ? "patch1.wasm" : "patch2.wasm";
  emscripten_dlopen(path, RTLD_NOW | RTLD_LOCAL, nullptr,
    [](void*, void* module) {
      auto candidate = reinterpret_cast<Entry>(dlsym(module, "__huxerui_preview_entry"));
      if (candidate) {
        currentEntry = candidate;
        revision = requested;
      } else {
        std::fprintf(stderr, "dlsym: %s\n", dlerror());
        composed = -2;
      }
    },
    [](void*) {
      std::fprintf(stderr, "dlopen: %s\n", dlerror());
      composed = -2;
    });
}
#endif
