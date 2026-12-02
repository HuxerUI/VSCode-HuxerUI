file(APPEND "${OUTPUT}" "
#include <emscripten/emscripten.h>
#include <huxerui/view.h>
extern \"C\" EMSCRIPTEN_KEEPALIVE huxerui::View __huxerui_preview_entry() {
  return ${FACTORY}();
}
")
