#include <cstdio>
#include <dlfcn.h>
#include <huxerui/testing/ui_test.h>

namespace {
using namespace huxerui;
using Entry = View (*)();
Entry currentEntry = nullptr;
State<int> revision;

View Root() {
  revision = UseState(0);
  (void)revision.Get();
  return currentEntry ? currentEntry() : Text("Waiting");
}
}

int main() {
  using namespace huxerui::testing;
  huxerui::Application application(Root);
  UiTest ui(application);
  (void)ui.Find(UiSelector::Text("Waiting")).One();
  const char* paths[] = {"patch1.wasm", "patch2.wasm"};
  const char* labels[] = {"First patch", "Second patch"};
  float markerY = 0;
  auto editor = ui.Find(UiSelector::Key("editor"));
  auto marker = ui.Find(UiSelector::Key("marker"));
  for (int i = 0; i < 2; ++i) {
    void* module = dlopen(paths[i], RTLD_NOW | RTLD_LOCAL);
    if (!module) {
      std::fprintf(stderr, "%s: %s\n", paths[i], dlerror());
      return 1;
    }
    auto candidate = reinterpret_cast<Entry>(dlsym(module, "__huxerui_preview_entry"));
    if (!candidate) {
      std::fprintf(stderr, "%s\n", dlerror());
      return 1;
    }
    currentEntry = candidate;
    revision = i + 1;
    ui.Pump();
    (void)ui.Find(UiSelector::Text(labels[i])).One();
    // The second entry observes the value written by the first patch's old callback.
    (void)ui.Find(UiSelector::Text(i == 0 ? "0" : "1")).One();
    if (i == 1) {
      if (!editor.One().focused || editor.One().value != "preview" || marker.One().bounds.y != markerY) {
        std::fprintf(stderr, "Lost focus, text, or scroll offset after replacement\n");
        return 1;
      }
      editor.EnterText("X");
      if (editor.One().value != "pXview") {
        std::fprintf(stderr, "Lost text selection after replacement\n");
        return 1;
      }
    }
    ui.Find(UiSelector::Key("increment")).Tap();
    ui.Pump();
    (void)ui.Find(UiSelector::Text(i == 0 ? "1" : "3")).One();
    if (i == 1) (void)ui.Find(UiSelector::Text("New child")).One();
    if (i == 0) {
      if (ui.Find(UiSelector::Key("scroll")).ScrollBy({0, 30}).y == 0) return 1;
      editor.Tap();
      editor.EnterText("preview");
      editor.SetSelection({1, 3});
      markerY = marker.One().bounds.y;
    }
    std::printf("Committed %s and observed count %d in the original window\n", labels[i], i == 0 ? 1 : 3);
  }
}
