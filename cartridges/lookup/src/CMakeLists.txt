# Builds the lookup tools on Windows (Linux uses the Makefile): lkbuild, lkdump, lkbooks and lookupd as programs that
# need no DLLs beside them. The libraries come from vcpkg.json through vcpkg:
#
#   cmake -B BUILD -S . -DCMAKE_TOOLCHAIN_FILE=VCPKG/scripts/buildsystems/vcpkg.cmake
#         -DVCPKG_TARGET_TRIPLET=x64-windows-static-release
#   cmake --build BUILD --config Release
#   cmake --install BUILD --prefix DIR        puts the four programs in DIR
#
# vcpkg cannot build Xapian in a folder whose path has a space.
cmake_minimum_required(VERSION 3.25)
project(cos-lookup CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_MSVC_RUNTIME_LIBRARY MultiThreaded)

set(PKG_CONFIG_EXECUTABLE "${VCPKG_INSTALLED_DIR}/${VCPKG_HOST_TRIPLET}/tools/pkgconf/pkgconf.exe" CACHE FILEPATH "")
find_package(PkgConfig REQUIRED)
find_package(zstd CONFIG REQUIRED)
find_package(Threads REQUIRED)
pkg_check_modules(LIBZIM REQUIRED IMPORTED_TARGET libzim)
pkg_check_modules(XAPIAN REQUIRED IMPORTED_TARGET xapian-core)

# utf8.manifest makes UTF-8 the programs' code page, so paths and arguments may hold any character.
# AVX2 is the oldest instruction set supported: processors from 2013 (Intel) and 2015 (AMD) on have it.
foreach(tool lkbuild lkdump lkbooks lookupd)
  add_executable(${tool} ${tool}.cpp utf8.manifest)
  target_compile_options(${tool} PRIVATE /W4 /utf-8 /arch:AVX2 /EHsc)
  target_compile_definitions(${tool} PRIVATE _CRT_SECURE_NO_WARNINGS _CRT_NONSTDC_NO_WARNINGS)
endforeach()

target_link_libraries(lkbuild PRIVATE zstd::libzstd Threads::Threads)
target_link_libraries(lkdump PRIVATE PkgConfig::LIBZIM)
target_link_libraries(lkbooks PRIVATE PkgConfig::XAPIAN)
target_link_libraries(lookupd PRIVATE PkgConfig::LIBZIM PkgConfig::XAPIAN zstd::libzstd Threads::Threads)

install(TARGETS lkbuild lkdump lkbooks lookupd RUNTIME DESTINATION .)
