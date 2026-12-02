const assert = require('node:assert/strict');
const test = require('node:test');
const { detectPreviewComponent } = require('../out/webHotReload');

const source = 'src/cards.cpp';
const before = `
#include <huxerui/huxerui.h>
// [[huxerui::composable]] View Ignored() {}
namespace app::cards {
[[huxerui::composable]]
huxerui::View Detail() { const auto pattern = R"ui({}")ui"; return Text("detail"); }
[[huxerui::composable]]
View Summary() { return Text("summary }"); }
}
`;

test('finds the changed namespaced component among multiple factories', () => {
  assert.deepEqual(detectPreviewComponent(source, before.replace('"detail"', '"updated"'), before),
    { source, factory: 'app::cards::Detail' });
  assert.deepEqual(detectPreviewComponent(source, before.replace('"summary }"', '"updated"'), before),
    { source, factory: 'app::cards::Summary' });
  assert.equal(detectPreviewComponent(source, before), undefined);
  assert.deepEqual(detectPreviewComponent(source, before, undefined, before.indexOf('return Text("detail")')),
    { source, factory: 'app::cards::Detail' });
});

test('leaves multi-component, signature, and shared edits to the full build', () => {
  for (const text of [
    before.replace('"detail"', '"new detail"').replace('"summary }"', '"new summary"'),
    before.replace('Detail()', 'Details()'),
    before.replace('#include <huxerui/huxerui.h>', '#include "shared.h"'),
    before.replace('return Text("detail");', '\n#define SHARED_VALUE 2\nreturn Text("detail");'),
    before + '\nint shared = 1;',
  ]) {
    assert.equal(detectPreviewComponent(source, text, before), undefined);
  }
  assert.equal(detectPreviewComponent('src/cards.hpp', before, before.replace('"detail"', '"old"')), undefined);
});

test('routes a broken edit inside a known body and its recovery to the same component', () => {
  const broken = before.replace('return Text("detail");', 'if (true) { return Text("detail");');
  const recovered = before.replace('"detail"', '"recovered"');
  const component = { source, factory: 'app::cards::Detail' };
  assert.deepEqual(detectPreviewComponent(source, broken, before), component);
  assert.deepEqual(detectPreviewComponent(source, recovered, broken), component);
});

test('uses the declared application root when a parameterized component in that file changes', () => {
  const original = `
namespace music {
[[huxerui::composable]]
View Row(std::function<void(int)> open) { return Text("Track"); }
View Main() { return Row({}); }
AppOptions Options() { return {}; }
}
const huxerui::Application application{music::Main, music::Options()};
`;
  const root = { source, factory: 'music::Main', application: true };
  assert.deepEqual(detectPreviewComponent(source, original, undefined, undefined, true), root);
  assert.deepEqual(detectPreviewComponent(source, original.replace('"Track"', '"Song"'), original, undefined, true), root);
  assert.equal(detectPreviewComponent(source, original.replace('Options()', 'Other()'), original, undefined, true), undefined);
});
