// The project's Web entry still creates and mounts its own module.
const applicationPrintErr = Module.printErr ?? ((...args) => console.error(...args));
Module.printErr = (...args) => {
  globalThis.dispatchEvent(new CustomEvent('huxerui-preview-diagnostic', { detail: String(args[0]) }));
  applicationPrintErr(...args);
};
Module.postRun ??= [];
Module.postRun.push(() => { globalThis.huxeruiPreviewModule = Module; });
