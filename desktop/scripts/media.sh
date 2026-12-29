#!/usr/bin/env bash
# Native builds only. Run from desktop/ with Bash, make and pkg-config.
set -eo pipefail
cd "$(dirname "$0")/.."
src="$PWD/.media-src"
out="$PWD/.media"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
prefix="$work/prefix"
jobs=${MEDIA_JOBS:-4}
exe=
flags=()
codec=()
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) platform=linux-x64 ;;
  Darwin-arm64|Darwin-x86_64)
    # Electron 44 and later require macOS 13 on both architectures.
    export MACOSX_DEPLOYMENT_TARGET=13.0
    platform=darwin-x64
    if [[ $(uname -m) = arm64 ]]; then platform=darwin-arm64; fi
    codec+=(STATIC_LDFLAGS=-lc++) ;;
  MINGW*-x86_64|UCRT*-x86_64)
    platform=win32-x64
    exe=.exe
    prefix=$(cygpath -m "$prefix")
    codec+=(OS=mingw_nt)
    flags+=(--extra-ldflags=-static) ;;
  *) echo "Unsupported media build host" >&2; exit 1 ;;
esac

mkdir -p "$src" "$prefix"
rm -rf "$out"
mkdir -p "$out/sources"
verify() {
  if command -v sha256sum >/dev/null; then
    printf '%s  %s\n' "$1" "$2" | sha256sum -c -
  else
    printf '%s  %s\n' "$1" "$2" | shasum -a 256 -c -
  fi
}

fetch() {
  local name=$1 digest=$2 url=$3
  local file="$src/$name" archive="$work/archive"
  shift 2

  if [[ -f "$file" ]] && ! verify "$digest" "$file"; then
    echo "Removing cached $name after SHA-256 verification failed" >&2
    rm -f "$file"
  fi
  if [[ ! -f "$file" ]]; then
    for url in "$@"; do
      if ! curl --fail --location --retry 3 --connect-timeout 15 --max-time 300 --output "$archive" "$url"; then
        echo "Download failed for $url" >&2
      elif ! verify "$digest" "$archive"; then
        echo "SHA-256 verification failed for $url" >&2
      else
        mv "$archive" "$file"
        break
      fi
      rm -f "$archive"
    done
    if [[ ! -f "$file" ]]; then
      echo "All download sources failed for $name" >&2
      return 1
    fi
  fi
  printf '%s  %s  %s\n' "$digest" "$name" "$url" >>"$out/SOURCES.txt"
  tar -xf "$file" -C "$work"
}
fetch ffmpeg-8.1.4.tar.xz 8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac \
  https://ffmpeg.org/releases/ffmpeg-8.1.4.tar.xz \
  https://distfiles.macports.org/ffmpeg/ffmpeg-8.1.4.tar.xz
# Backport the MMX vertical filter guard from FFmpeg 62285be for 8.1.4.
# With --disable-x86asm the C yuv2planeX needs the ordinary filter layout.
# Keep the patch here so the distributed sources/media.sh reproduces it.
if [[ $platform == *-x64 ]]; then
  patch -N -d "$work/ffmpeg-8.1.4" -p1 -F 0 <<'PATCH'
--- a/libswscale/x86/swscale_template.c
+++ b/libswscale/x86/swscale_template.c
@@ -1358,7 +1358,9 @@
                     }
                 }
             } else {
+#if HAVE_MMXEXT_EXTERNAL
                 c->use_mmx_vfilter= 1;
+#endif
                 if (use_mmxext_packed_writers) {
                     switch (c->opts.dst_format) {
                     case AV_PIX_FMT_RGB32:   c->yuv2packedX = RENAME(yuv2rgb32_X);   break;
PATCH
  verify b8fd8f433607a72f7e91abc8cac13b95a4d58f96fd081b4d07cf1cdb05389d31 \
    "$work/ffmpeg-8.1.4/libswscale/x86/swscale_template.c"
fi
fetch openh264-2.7.0.tar.gz 5178775c8b440073e70920e97d195efff721c0e56d0a78cc82c919e95d54924d \
  https://codeload.github.com/cisco/openh264/tar.gz/refs/tags/v2.7.0 \
  https://distfiles.macports.org/openh264/openh264-2.7.0.tar.gz
fetch zlib-1.4.tar.xz 4f11c512053d7bab8d9e9b89bde3575add3e4c50a383b42ef6cb837035fc5a7c \
  https://zlib.net/zlib-1.4.tar.xz \
  https://github.com/madler/zlib/releases/download/v1.4/zlib-1.4.tar.xz
cp "$src/ffmpeg-8.1.4.tar.xz" "$src/zlib-1.4.tar.xz" "$out/sources/"
cp scripts/media.sh "$out/sources/"
cp scripts/MEDIA.txt "$out/"
cd "$work"
# Exclude upstream test vectors, retain all build sources before compilation.
tar -czf "$out/sources/openh264-source.tar.gz" --exclude=openh264-2.7.0/res openh264-2.7.0
cp ffmpeg-8.1.4/COPYING.LGPLv2.1 "$out/"
cp ffmpeg-8.1.4/LICENSE.md "$out/FFmpeg-LICENSE.md"
cp openh264-2.7.0/LICENSE "$out/OpenH264-LICENSE.txt"
cp zlib-1.4/LICENSE "$out/zlib-LICENSE.txt"

if [[ -n "$exe" ]]; then
  cp "${MINGW_PREFIX:-/ucrt64}/share/licenses/winpthreads/COPYING" "$out/winpthreads-COPYING.txt"
  make -C zlib-1.4 -j"$jobs" -f win32/Makefile.gcc libz.a
  mkdir -p "$prefix/include" "$prefix/lib"
  cp zlib-1.4/z{conf,lib}.h "$prefix/include/"
  cp zlib-1.4/libz.a "$prefix/lib/"
else
  (cd zlib-1.4 && ./configure --static --prefix="$prefix" && make -j"$jobs" install)
fi
make -C openh264-2.7.0 -j"$jobs" PREFIX="$prefix" USE_ASM=No "${codec[@]}" install-static
export PKG_CONFIG_LIBDIR="$prefix/lib/pkgconfig"
unset PKG_CONFIG_PATH
cd ffmpeg-8.1.4
./configure --disable-autodetect --disable-gpl --disable-nonfree --disable-version3 \
  --disable-shared --enable-static --disable-debug --disable-doc --disable-ffplay \
  --disable-network --disable-iconv --disable-x86asm --disable-indevs --enable-indev=lavfi --disable-outdevs \
  --enable-zlib --enable-libopenh264 --pkg-config-flags=--static \
  --extra-cflags="-I$prefix/include" --extra-ldflags="-L$prefix/lib" "${flags[@]}"
grep -Fx '#define CONFIG_GPL 0' config.h
grep -Fx '#define CONFIG_NONFREE 0' config.h
grep -Fx '#define CONFIG_VERSION3 0' config.h
make -j"$jobs" "ffmpeg$exe" "ffprobe$exe"
for name in ffmpeg ffprobe; do
  cp "$name$exe" "$out/"
  "$out/$name$exe" -L 2>&1 | grep 'Lesser General Public License'
done
"$out/ffmpeg$exe" -hide_banner -h filter=amix | grep normalize
"$out/ffmpeg$exe" -hide_banner -encoders | grep libopenh264
# Exercise the native toolchain while it is still on the target runner.
"$out/ffmpeg$exe" -v error -f lavfi -i color=s=320x180:d=0.4 -f lavfi -i sine=duration=0.4 \
  -c:v libopenh264 -b:v 500k -pix_fmt yuv420p -c:a aac "$work/check.mp4"
"$out/ffprobe$exe" -v error -show_entries stream=codec_name "$work/check.mp4" | grep h264
echo "$platform" >"$out/platform"
