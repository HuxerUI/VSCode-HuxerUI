cmake_minimum_required(VERSION 3.20)
project(HuxerUIHotPreview LANGUAGES CXX)

if (NOT EMSCRIPTEN OR NOT EMSCRIPTEN_VERSION VERSION_EQUAL "4.0.19")
    message(FATAL_ERROR "Hot preview requires Emscripten 4.0.19.")
endif ()

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_INTERPROCEDURAL_OPTIMIZATION OFF)
set(CMAKE_RUNTIME_OUTPUT_DIRECTORY "$<1:${CMAKE_BINARY_DIR}>")
find_package(HuxerUI CONFIG REQUIRED COMPONENTS static PATHS "${PREVIEW_SDK}/lib/cmake/HuxerUI"
    NO_DEFAULT_PATH NO_CMAKE_FIND_ROOT_PATH)

if (PREVIEW_COMPONENT_CONFIG)
    include("${PREVIEW_COMPONENT_CONFIG}")
    huxerui_resolve_host_tool("hcg" preview_hcg)
    if (preview_application)
        set(preview_entry_command "-DINPUT=${CMAKE_BINARY_DIR}/component.cpp"
            "-DOUTPUT=${CMAKE_BINARY_DIR}/component.cpp" -DSIDE=ON -P
            "${CMAKE_CURRENT_SOURCE_DIR}/application-entry.cmake")
    else ()
        set(preview_entry_command -DOUTPUT=${CMAKE_BINARY_DIR}/component.cpp -DFACTORY=${preview_factory}
            -P "${CMAKE_CURRENT_SOURCE_DIR}/entry.cmake")
    endif ()
    add_custom_command(OUTPUT "${CMAKE_BINARY_DIR}/component.cpp"
        COMMAND "${preview_hcg}" --input "${preview_source}" --output "${CMAKE_BINARY_DIR}/component.cpp"
        COMMAND "${CMAKE_COMMAND}" ${preview_entry_command}
        DEPENDS "${preview_source}" "${preview_hcg}" "${PREVIEW_COMPONENT_CONFIG}"
                "${CMAKE_CURRENT_SOURCE_DIR}/entry.cmake" "${CMAKE_CURRENT_SOURCE_DIR}/application-entry.cmake"
        VERBATIM)
    add_executable(patch "${CMAKE_BINARY_DIR}/component.cpp")
    set_target_properties(patch PROPERTIES SUFFIX ".wasm")
    target_include_directories(patch PRIVATE "${preview_include}" "${PREVIEW_SDK}/include")
    target_include_directories(patch SYSTEM PRIVATE "${preview_system_include}")
    target_compile_definitions(patch PRIVATE ${preview_define})
    target_compile_options(patch PRIVATE ${preview_option} -O0 -g0 -fPIC -fexceptions -Wno-return-type-c-linkage)
    target_precompile_headers(patch PRIVATE <huxerui/huxerui.h>)
    target_link_options(patch PRIVATE -O0 -sSIDE_MODULE=2 -fexceptions)
else ()
    add_executable(host host.cpp)
    set_target_properties(host PROPERTIES SUFFIX ".js")
    # Keep initial Side files out of the link command. Emscripten 4.0.19's
    # linker crashes on some valid C++ Side modules when they are prelinked.
    get_target_property(sdk_link HuxerUI::huxerui_static INTERFACE_LINK_OPTIONS)
    get_target_property(sdk_archive HuxerUI::huxerui_static IMPORTED_LOCATION)
    list(REMOVE_ITEM sdk_link "-sEXPORTED_RUNTIME_METHODS=stringToNewUTF8")
    target_link_libraries(host PRIVATE "-Wl,--whole-archive" "${sdk_archive}" "-Wl,--no-whole-archive")
    target_include_directories(host PRIVATE "${PREVIEW_SDK}/include")
    target_compile_options(host PRIVATE -O0 -g0 -fPIC -fexceptions)
    # --bind must precede our library so it overrides the SDK's default alias.
    target_link_options(host PRIVATE ${sdk_link} -O0 -Wl,--export-all -sMAIN_MODULE=2 -sDYNAMIC_EXECUTION=0
        --js-library "${CMAKE_CURRENT_SOURCE_DIR}/embind-4.0.19.js"
        --preload-file "${PREVIEW_RESOURCES}@/")
    set_property(TARGET host APPEND PROPERTY LINK_OPTIONS "-sEXPORTED_RUNTIME_METHODS=FS,stringToNewUTF8")
    set_property(TARGET host APPEND PROPERTY LINK_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/embind-4.0.19.js")
endif ()
