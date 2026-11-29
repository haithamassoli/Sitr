# Sitr Blur (browser extension)

Hides women, men or everyone in web videos as they play: YouTube first, and any site with a readable `<video>`.
Detection runs in the browser on the CPU (ONNX Runtime Web, WASM SIMD, one thread per worker). The extension
has no network permission beyond the page it runs on, and frames stay in memory.

It is separate from the Mac app and from `browser-extension/` (Sitr Music), and needs neither.

## Options (popup)

| Option | Values |
|---|---|
| Who to hide | Women, Men, Everyone |
| Strict | Also hide Unknown: no visible face, face under 32 px, classifier below 0.80, or not classified yet (default on) |
| Shape | Box, Rounded, Oval, Whole video (cover the full frame while anyone hidden is on screen) |
| Style | Blur, Pixels, Solid colour (with colour picker) |
| Strength | Blur radius / pixel size, 1–100 |
| Extra margin | 0–50 % around each person |
| Cover when unsure | Whole-video cover while loading, after a seek, when detection stalls, or when the video can't be read (DRM, cross-origin) |
| Per site | On/off for the current site |
| Shortcut | Alt+Shift+B pauses or resumes everywhere (change it at `chrome://extensions/shortcuts`) |

## How it works

```
content.js → blur.js (page, isolated world)          engine.html (hidden extension iframe)
  finds <video>, reads an RGBA frame at 8 fps  ──►     worker.js?role=detect   YOLOX-Nano 416 → persons
  tracks people (port of Tracker.swift)        ◄──                            YuNet 640     → faces
  sends 224 px face crops                      ──►     worker.js?role=classify FairFace ViT  → P(woman)
  paints the cover on a canvas over the video every animation frame
```

- Frames cross as transferable RGBA buffers. Transferring a video-backed `ImageBitmap` to the extension process
  hung the page in Chrome 152.
- Classification runs once per tracked person and is re-checked while they are on screen. Hiding takes one
  confident result; showing someone takes three in a row, so a profile the ViT gets wrong once is still covered.
- Measured on an M-series Mac, one thread: YOLOX-Nano 36 ms, YuNet 26 ms, ViT int8 ~800 ms per face (in its own
  worker, so detection keeps running). YouTube keeps 60 fps with no long tasks.

| Model | Licence | Size |
|---|---|---|
| [YOLOX-Nano](https://github.com/Megvii-BaseDetection/YOLOX) 0.1.1rc0 ONNX | Apache-2.0 | 3.7 MB |
| [YuNet 2023mar](https://huggingface.co/opencv/face_detection_yunet) | MIT | 0.2 MB |
| [dima806/fairface_gender_image_detection](https://huggingface.co/dima806/fairface_gender_image_detection) int8 ONNX ([onnx-community](https://huggingface.co/onnx-community/fairface_gender_image_detection-ONNX)), the Mac app's model | Apache-2.0, FairFace CC BY 4.0 | 87 MB |
| [onnxruntime-web](https://www.npmjs.com/package/onnxruntime-web) 1.31.1, WASM build only | MIT | 15 MB |

Licence texts are in `licenses/`.

## Develop

```sh
./fetch-assets.sh   # downloads vendor/ort and models/ (gitignored), checks SHA-256
npm test            # node --test, pure logic in lib/core.js
```

Load unpacked: `chrome://extensions` → Developer mode → Load unpacked → `blur-extension/`.
`./package.sh` builds `build/sitr-blur-extension-<version>.zip` for the Chrome Web Store.

Each overlay canvas carries its last detection as JSON in `data-sitr-blur` (people, faces, categories, P(woman),
milliseconds), so page-side tests can read it without access to the isolated world.

## Limits

- Not covered: people the detector misses (small or far away, heavy occlusion), `<img>`, CSS backgrounds,
  `<canvas>` players, and videos in a native `<video>` fullscreen (site players such as YouTube's are fine).
- Women/men accuracy is the ViT's: 93.7 % on the Mac app's eval, lower on profiles and blurry frames.
- A newly appearing person can be visible for about one detection interval (~125–200 ms) before the cover.
- Silhouette masks and WebGPU are not used; both would be a later change.
