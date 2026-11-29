#!/bin/sh
# Downloads the runtime and model files into vendor/ and models/ (gitignored) and checks each SHA-256.
# Run once before loading the unpacked extension or packaging it. Nothing is downloaded at run time.
set -eu
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

get() { # url sha256 dest
  if [ -f "$3" ] && [ "$(shasum -a 256 "$3" | cut -d' ' -f1)" = "$2" ]; then return; fi
  echo "fetching $1"
  curl -fsSL --retry 3 -o "$tmp/dl" "$1"
  actual=$(shasum -a 256 "$tmp/dl" | cut -d' ' -f1)
  [ "$actual" = "$2" ] || { echo "checksum mismatch for $3: $actual" >&2; exit 1; }
  mkdir -p "$(dirname "$3")"
  mv "$tmp/dl" "$3"
}

# ONNX Runtime Web 1.31.1 (MIT): only the WASM build, no WebGPU/WebGL. Each extracted file is pinned too.
ort_files="ort.wasm.min.mjs:c21d9c326d453a4a61398270c804d5979e118540597cb0c07f7b3d64e6098234
ort-wasm-simd-threaded.mjs:30ed0b5cd1182ede931fea448afb567d4dc705ec957af09f108a2be5f770dac3
ort-wasm-simd-threaded.wasm:4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d"
ort_ok() {
  for entry in $ort_files; do
    [ "$(shasum -a 256 "vendor/ort/${entry%%:*}" 2>/dev/null | cut -d' ' -f1)" = "${entry#*:}" ] || return 1
  done
}
if ! ort_ok; then
  get https://registry.npmjs.org/onnxruntime-web/-/onnxruntime-web-1.31.1.tgz \
    bdccdb9fbb9ab537247c0c734e9b1d2b1b338b4f2a09faa58f0dc1cfa27c312c "$tmp/ort.tgz"
  mkdir -p vendor/ort
  for entry in $ort_files; do
    tar -xzf "$tmp/ort.tgz" -C "$tmp" "package/dist/${entry%%:*}"
    cp "$tmp/package/dist/${entry%%:*}" vendor/ort/
  done
  ort_ok || { echo "onnxruntime-web files do not match their checksums" >&2; exit 1; }
fi

# Person detector: YOLOX-Nano 416 (Megvii, Apache-2.0), official ONNX from release 0.1.1rc0.
get https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_nano.onnx \
  c789161ed43c8269fcd4e67c67eeeb4e80c622da2eb296a20bc6007bd18a0b7d models/yolox_nano.onnx
# Face detector: YuNet 2023mar (OpenCV Zoo, MIT).
get https://huggingface.co/opencv/face_detection_yunet/resolve/3cc26e7f1014a5ee5d74a42acee58bafc9d0a310/face_detection_yunet_2023mar.onnx \
  8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4 models/yunet.onnx
# Gender: dima806/fairface_gender_image_detection ViT-B/16 (Apache-2.0, FairFace CC BY 4.0), the Mac app's model, int8 ONNX.
get https://huggingface.co/onnx-community/fairface_gender_image_detection-ONNX/resolve/8e2913896361751b45f598ab1bcd914541a51ee2/onnx/model_int8.onnx \
  bffd871d6e8ce462f201f252ab3558ee3ea6d8340e228978ea6ecb7ee7fe9424 models/gender.onnx
echo "assets ready"
