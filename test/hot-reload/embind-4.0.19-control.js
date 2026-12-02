// Diagnostic link input for Emscripten 4.0.19. Its default i64 alias shares
// the double-returning JS function object, including its mutable Wasm signature.
addToLibrary({
  _emval_invoke_i64__deps: ['_emval_invoke'],
  _emval_invoke_i64: (caller, handle, method, destructors, args) =>
    __emval_invoke(caller, handle, method, destructors, args),
});
