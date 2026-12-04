#!/bin/sh
# Builds build/sitr-blur-extension-<version>.zip with the runtime and models included.
set -eu
cd "$(dirname "$0")"
./fetch-assets.sh
version=$(python3 -c 'import json; print(json.load(open("manifest.json"))["version"])')
mkdir -p ../build
archive="../build/sitr-blur-extension-$version.zip"
rm -f "$archive"
zip -q -r "$archive" manifest.json background.js content.js blur.js images.js engine.html engine.js offscreen.html offscreen.js \
  worker.js popup.html popup.js \
  lib icons licenses vendor models -x '*.DS_Store'
python3 - "$archive" <<'PY'
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    names = set(z.namelist())
    m = json.loads(z.read('manifest.json'))
    assert m['manifest_version'] == 3
    need = [m['background']['service_worker'], m['action']['default_popup'], 'engine.js', 'worker.js',
            'models/yolox_nano.onnx', 'models/yunet.onnx', 'models/classifier.onnx', 'offscreen.html', 'offscreen.js',
            'vendor/ort/ort.wasm.min.mjs', 'vendor/ort/ort-wasm-simd-threaded.mjs', 'vendor/ort/ort-wasm-simd-threaded.wasm']
    need += [p for w in m['web_accessible_resources'] for p in w['resources']]
    need += list(m['icons'].values()) + [f for c in m['content_scripts'] for f in c['js']]
    for path in need:
        assert path in names, path
    assert not any(n.startswith('tests/') for n in names)
print(sys.argv[1])
PY
