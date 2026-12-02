#include <emscripten/emscripten.h>

extern "C" EMSCRIPTEN_KEEPALIVE int probe_revision() { return PATCH_VERSION; }

#ifdef HUXERUI_PROBE
#include <huxerui/view.h>

namespace {
using namespace huxerui;
[[huxerui::composable]]
View PreviewCard() {
  const auto count = UseState(0);
  const auto input = UseState(TextEditingValue::FromText(""));
  auto label = Text(std::to_string(count.Get())).Key("count");
  auto button = Button("Increment").OnClick([count] { count += PATCH_VERSION; }).Key("increment");
  auto editor = TextField(input).OnChanged([input](const TextEditingValue& value) { input = value; }).Key("editor");
  auto scroll = ScrollView(Column{Text("Top").Key("marker"), Spacer().With(Frame{100, 600})})
                    .With(Frame{180, 80}).Key("scroll");
  if constexpr (PATCH_VERSION == 1) {
    return Column{Text("First patch"), std::move(label), std::move(button), std::move(editor), std::move(scroll)};
  }
  return Column{Text("Second patch"), std::move(label), std::move(button), std::move(editor), std::move(scroll),
                Text("New child").With(Frame{150, 32})};
}
}

extern "C" EMSCRIPTEN_KEEPALIVE huxerui::View __huxerui_preview_entry() {
  return PreviewCard();
}
#endif
