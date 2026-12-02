// Give the two Embind ABI signatures distinct function identities when
// the 4.0.19 dynamic linker inserts them into the Wasm table.
addToLibrary({
  _emval_invoke_i64__deps: ['_emval_invoke'],
  _emval_invoke_i64: (caller, handle, method, destructors, args) =>
    __emval_invoke(caller, handle, method, destructors, args),
});
