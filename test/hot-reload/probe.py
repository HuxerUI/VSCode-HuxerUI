"""Build two real Side modules and check each one in a single Main instance."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--emsdk", required=True, type=Path)
    parser.add_argument("--sdk", type=Path, help="Installed HuxerUI prefix. Omit for the loader-only control.")
    parser.add_argument("--main-module", choices=["0", "1", "2"], default="2",
                        help="Use 0 with --web for the static mount control.")
    parser.add_argument("--late-only", action="store_true", help="Load both patches after mounting the host.")
    parser.add_argument("--archive", type=Path, help="Test a source-built Web archive with the matching SDK headers.")
    parser.add_argument("--whole-sdk", action="store_true", help="Retain the SDK archive during Web host linking.")
    parser.add_argument("--link-option", action="append", default=[], help="Extra Web link option for a diagnostic run.")
    parser.add_argument("--module-option", action="append", default=[], help="Apply a matching ABI option to Main and Side.")
    parser.add_argument("--node", default="node")
    parser.add_argument("--web", action="store_true", help="Build the real Webview fixture (requires --sdk).")
    parser.add_argument("--code", type=Path, help="VS Code executable to run the --web fixture in an isolated profile.")
    args = parser.parse_args()
    if args.web and not args.sdk:
        parser.error("--web requires --sdk")
    if args.main_module == "0" and not args.web:
        parser.error("The static mount control requires --web")
    if not args.web and (args.code or args.archive or args.link_option or args.whole_sdk):
        parser.error("Web link options require --web")

    sources = Path(__file__).resolve().parent
    emsdk = args.emsdk.resolve()
    compiler = [sys.executable, emsdk / "upstream/emscripten/em++.py"]
    env = dict(os.environ, EM_CONFIG=str(emsdk / ".emscripten"))
    label = args.sdk.resolve().name if args.sdk else "loader"
    platform = "-web" if args.web else ""
    if args.late_only:
        platform += "-late"
    if args.archive:
        platform += "-source"
    if args.whole_sdk:
        platform += "-whole"
    if args.link_option or args.module_option:
        platform += "-" + hashlib.sha256(repr((args.link_option, args.module_option)).encode()).hexdigest()[:8]
    build = sources.parents[1] / "build/live-preview/hot-reload/probe" / f"{label}-main{args.main_module}{platform}"
    build.mkdir(parents=True, exist_ok=True)
    result = build / "webview-result.json"
    if args.web:
        result.unlink(missing_ok=True)
    log_path = build / "probe.log"
    print(f"Build log: {log_path}", flush=True)
    with log_path.open("w", encoding="utf-8") as log:
        def run(command):
            print(shlex.join(map(str, command)), file=log, flush=True)
            result = subprocess.run(command, cwd=build, env=env, stdout=log, stderr=subprocess.STDOUT)
            if result.returncode:
                raise SystemExit(f"Failed ({result.returncode}). See {log_path}")

        run([*compiler, "--version"])
        flags = ["-std=c++20", "-O0", "-fPIC", "-fexceptions", *args.module_option]
        libraries = []
        if args.sdk:
            sdk = args.sdk.resolve()
            flags.extend(["-DHUXERUI_PROBE", "-I", sdk / "include", "-Wno-return-type-c-linkage"])
            lib = sdk / "share/huxerui/platform/web/emscripten-4.0.19"
            libraries = [lib / "libhuxerui_testing.a", lib / "libhuxerui.a", "--bind", "-lidbfs.js"]

        component = sources / "patch.cpp"
        if args.sdk:
            tool = "hcg.exe" if os.name == "nt" else "hcg"
            tools = list((sdk / "share/huxerui/tools").rglob(tool))
            if len(tools) != 1:
                raise SystemExit(f"Expected one SDK host hcg, found {tools}")
            generated = build / "component.cpp"
            run([tools[0], "--input", component, "--output", generated])
            component = generated
        for revision in (1, 2):
            run([*compiler, *flags, "-sSIDE_MODULE=2", f"-DPATCH_VERSION={revision}",
                 component, "-o", f"patch{revision}.wasm"])

        if args.web:
            config = sdk / "lib/cmake/HuxerUI"
            web_flags = ["--pre-js", config / "HuxerUIWebPlatformRegistry.js", "--pre-js",
                         config / "HuxerUIWebFileSystem.js", "--preload-file",
                         str(sdk / "share/huxerui/resources") + "@/", "--bind", "--no-entry", "-lidbfs.js",
                         "-sMODULARIZE=1", "-sEXPORT_ES6=1", "-sENVIRONMENT=web", "-sALLOW_MEMORY_GROWTH=1",
                         "-sSTACK_SIZE=1048576", "-sEXPORTED_RUNTIME_METHODS=stringToNewUTF8,FS"]
            linked_side = [] if args.late_only or args.main_module == "0" else ["patch1.wasm"]
            if args.main_module == "0":
                flags.append("-DHUXERUI_STATIC_CONTROL")
            archive = args.archive.resolve() if args.archive else lib / "libhuxerui.a"
            archives = ["-Wl,--whole-archive", archive, "-Wl,--no-whole-archive"] if args.whole_sdk else [archive]
            run([*compiler, *flags, sources / "web_host.cpp", *linked_side, *archives,
                 *web_flags, *args.link_option, "--profiling-funcs", f"-sMAIN_MODULE={args.main_module}", "-sDYNAMIC_EXECUTION=0",
                 "-o", "host.mjs"])
            print(f"Webview fixture ready in {build}", flush=True)
            if args.code:
                env["HUXERUI_WEB_PROBE"] = str(build)
                env["HUXERUI_PROBE_MAIN_MODULE"] = args.main_module
                run([args.code, "--new-window", "--disable-extensions", "--skip-welcome", "--skip-release-notes",
                     "--disable-workspace-trust", "--user-data-dir", build / "vscode-user",
                     "--extensions-dir", build / "extensions", "--extensionDevelopmentPath", sources.parents[1],
                     "--extensionTestsPath", sources / "webview.cjs", "--wait"])
                outcome = json.loads(result.read_text(encoding="utf-8"))
                if not outcome["success"]:
                    raise SystemExit(outcome["error"])
                print(outcome["events"])
            return

        host = sources / ("host.cpp" if args.sdk else "loader.cpp")
        # Linking against the first Side gives MAIN_MODULE=2 its initial imports.
        # The second Side is only provided as data and must resolve at run time.
        run([*compiler, *flags, host, *([] if args.late_only else ["patch1.wasm"]), *libraries,
             f"-sMAIN_MODULE={args.main_module}", "-sDYNAMIC_EXECUTION=0", "-sENVIRONMENT=node",
             "--embed-file", "patch1.wasm", "--embed-file", "patch2.wasm", "-o", "host.cjs"])
        run([args.node, "--disallow-code-generation-from-strings", "host.cjs"])
    print("Both revisions passed.", flush=True)


if __name__ == "__main__":
    main()
