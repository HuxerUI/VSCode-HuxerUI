# CMAKE_PROJECT_INCLUDE for the dedicated dynamic application preview build.
include_guard(GLOBAL)

function(huxerui_attach_application_preview)
    if (NOT TARGET "${HUXERUI_PREVIEW_TARGET}" OR NOT EMSCRIPTEN_VERSION VERSION_EQUAL "4.0.19")
        message(FATAL_ERROR "An Emscripten 4.0.19 application target is required for hot preview.")
    endif ()
    set(templates "${HUXERUI_PREVIEW_TEMPLATES}")
    get_target_property(sources "${HUXERUI_PREVIEW_TARGET}" SOURCES)
    string(SHA256 hash "${HUXERUI_PREVIEW_SOURCE}")
    string(SUBSTRING "${hash}" 0 16 hash)
    get_filename_component(name "${HUXERUI_PREVIEW_SOURCE}" NAME)
    set(generated "${CMAKE_BINARY_DIR}/hcg/${HUXERUI_PREVIEW_TARGET}/${hash}/${name}")
    if (generated IN_LIST sources)
        set(input "${generated}")
    elseif (HUXERUI_PREVIEW_SOURCE IN_LIST sources)
        set(input "${HUXERUI_PREVIEW_SOURCE}")
    else ()
        message(FATAL_ERROR "Could not map the original application source to its CMake target.")
    endif ()
    set(replacement "${CMAKE_BINARY_DIR}/preview-app.cpp")
    add_custom_command(OUTPUT "${replacement}"
        COMMAND "${CMAKE_COMMAND}" "-DINPUT=${input}" "-DOUTPUT=${replacement}" -P "${templates}/application-entry.cmake"
        DEPENDS "${input}" "${templates}/application-entry.cmake" VERBATIM)
    list(REMOVE_ITEM sources "${input}")
    set_property(TARGET "${HUXERUI_PREVIEW_TARGET}" PROPERTY SOURCES "${sources};${replacement};${templates}/host.cpp")
    target_compile_definitions("${HUXERUI_PREVIEW_TARGET}" PRIVATE HUXERUI_PREVIEW_APPLICATION)
    target_compile_options("${HUXERUI_PREVIEW_TARGET}" PRIVATE -fPIC)

    # This interface target follows the application's SDK and library link
    # interfaces so the Embind override is processed after --bind.
    add_library(huxerui_preview_link INTERFACE)
    target_link_options(huxerui_preview_link INTERFACE -sMAIN_MODULE=2 -Wl,--export-all
        "-sEXPORTED_RUNTIME_METHODS=FS,stringToNewUTF8"
        "SHELL:--js-library \"${templates}/embind-4.0.19.js\""
        "SHELL:--pre-js \"${templates}/application-module.js\"")
    target_link_libraries("${HUXERUI_PREVIEW_TARGET}" PRIVATE huxerui_preview_link)
    set_property(TARGET "${HUXERUI_PREVIEW_TARGET}" APPEND PROPERTY LINK_DEPENDS
        "${templates}/embind-4.0.19.js" "${templates}/application-module.js")
endfunction()

# The SDK defers its source rewrite when huxerui_add_app is called. Enqueue
# our attachment after that rewrite so the source locations stay unchanged.
function(huxerui_enqueue_application_preview)
    cmake_language(DEFER CALL huxerui_attach_application_preview)
endfunction()

cmake_language(DEFER CALL huxerui_enqueue_application_preview)
