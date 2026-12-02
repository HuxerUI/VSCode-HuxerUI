#include <cstdio>
#include <dlfcn.h>

int main() {
  const char* paths[] = {"patch1.wasm", "patch2.wasm"};
  for (int i = 0; i < 2; ++i) {
    void* module = dlopen(paths[i], RTLD_NOW | RTLD_LOCAL);
    if (!module) {
      std::fprintf(stderr, "%s: %s\n", paths[i], dlerror());
      return 1;
    }
    auto revision = reinterpret_cast<int (*)()>(dlsym(module, "probe_revision"));
    if (!revision || revision() != i + 1) {
      std::fprintf(stderr, "Wrong revision from %s\n", paths[i]);
      return 1;
    }
    std::printf("Loaded revision %d\n", i + 1);
  }
}
