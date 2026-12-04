# Sitr Blur (browser extension)

Hides women, men or everyone in web videos as they play and in page images (`<img>`, like HaramBlur): YouTube first,
and any site with a readable `<video>`. Detection runs in the browser on the CPU (ONNX Runtime Web, WASM SIMD), no GPU,
no server. Pixels stay in memory; the only network use is re-fetching image addresses the page already loads (no
cookies, no referrer) so cross-origin pictures can be read.

It is separate from the Mac app and from `browser-extension/` (Sitr Music), and needs neither.

## Options (popup)

| Option | Values |
|---|---|
| Who to hide | Women, Men, Everyone |
| Strict | Also hide Unknown: no visible face, face short side under 32 px, body under 40 px, classifier below 0.80, or not classified yet (default on) |
| Shape | Box, Rounded, Oval, Whole video (cover the full frame while anyone hidden is on screen) |
| Style | Blur, Pixels, Solid colour (with colour picker) |
| Strength | Blur radius / pixel size, 1–100 |
| Extra margin | 0–50 % around each person |
| Images | Also hide people in images (default on): every image starts blurred and is shown once checked |
| Cover when unsure | Whole-video cover while loading, after a seek (solid while the frame is still buffering), when detection stalls, or when the video can't be read (DRM, cross-origin) |
| Per site | On/off for the current site |
| Shortcut | Alt+Shift+B pauses or resumes everywhere (change it at `chrome://extensions/shortcuts`) |

## How it works

```
videos  content.js → blur.js (page)                     engine.html (hidden extension iframe, per page, 1 thread)
          RGBA frame at 8 fps                    ──►     worker.js?role=detect   YOLOX-Nano 416 → persons, YuNet 640 → faces
          tracks people (port of Tracker.swift)  ◄──
          128 px face crops                      ──►     worker.js?role=classify MobileNetV3 128 → P(woman)
          paints the cover over the video every animation frame

images  content.js: <style> img:not([data-sitr-ok]) { filter: blur } at document_start, before first paint
        images.js: MutationObserver + load events find <img>; IntersectionObserver sends the ones near the viewport
          image URL ──► background.js ──► offscreen.html (one per browser, cross-origin isolated, 4 threads)
                                            fetch (no cookies) → worker.js?role=image: persons, faces (largest 12), 3-view gender
          categories ◄── marks the image data-sitr-ok=<per-page token> when no one in it is hidden
```

- Video frames cross as transferable RGBA buffers. Transferring a video-backed `ImageBitmap` to the extension process
  hung the page in Chrome 152.
- Video: classification runs per tracked person and is re-checked while they are on screen. Hiding takes one
  confident result; showing someone takes three in a row. In strict mode one uncertain result hides again, and a shown
  person with no agreeing result for 5 s goes back to Unknown. A scene cut (32x32 luma difference) or two people
  crossing resets those tracks' categories, and replies for the old generation are dropped.
- Images get one look instead of many frames, so each face is classified three times (as cropped, mirrored, and with
  25 % more context) and keeps a category only when all three agree. A person with no visible face, a face under 32 px,
  or a disagreement is Unknown. The whole image stays covered when anyone in it is hidden.
- What is judged is what is on screen: when the page can read its own copy (same origin, `data:`, `blob:`, CORS) its
  drawn pixels are sent, plus the file's bytes when it is an animation (their categories are added, so they can only
  cover more). Otherwise the engine fetches the URL without cookies or referrer (`cache: no-store`, 20 MB cap, never
  to loopback/private/local hosts by name or IP; redirects are refused, so such an image falls back to "cover when
  unsure"). A fetched picture whose aspect ratio differs from the
  displayed one (a sign-in wall, a placeholder) does not count. Unreadable images stay covered ("cover when unsure").
- SVGs are rasterised in the offscreen document; animations (GIF, animated WebP/PNG/AVIF) are judged on four frames
  spread over them. Images under 48 px on the short side (icons, sprites) are never covered.
- Verdicts are cached per URL (2,000 per page, 3,000 in the engine) in memory only. A cloned, re-pointed or
  `<picture>`-switched image is covered again until its own verdict.
- The offscreen document has COOP/COEP from the manifest, so `crossOriginIsolated` is true and ORT runs up to 4 WASM threads (half the cores).
  The video engine stays an iframe in the page (a page-embedded frame can't be isolated) on 1 thread.

### Models

| Model | Licence | Size | ms, 1 thread | ms, 4 threads |
|---|---|---|---|---|
| [YOLOX-Nano](https://github.com/Megvii-BaseDetection/YOLOX) 0.1.1rc0, 416 | Apache-2.0 | 3.7 MB | 36–50 | 24–27 |
| [YuNet 2023mar](https://huggingface.co/opencv/face_detection_yunet), 640 | MIT | 0.2 MB | 26–31 | 12–16 |
| Gender: MobileNetV3-Large 128, trained here (`Models/browser/`, `licenses/SOURCE-classifier.md`) | Sitr's; FairFace CC BY 4.0 | 17 MB | 18 | 6 |
| [onnxruntime-web](https://www.npmjs.com/package/onnxruntime-web) 1.31.1, WASM build only | MIT | 15 MB | | |

Measured on an M3 in Chrome for Testing 152 with other jobs running, p50. The previous gender model, the Mac app's
FairFace ViT-B/16 (int8, 87 MB), took 970–1700 ms per face on 1 thread and 370–415 ms on 4.

### Choosing the gender model

Nine CPU-friendly backbones were timed in ORT Web WASM (untrained, speed only), then three of the fast ones were trained on
all 86k FairFace 1.25 faces, cropped exactly as the extension crops them (YuNet, 1.4x square), with the ViT as teacher
(0.5 cross-entropy + 0.5 KL at T=2). Accuracy is on the Mac app's Wikimedia Commons set (232 single-face portraits:
hijab, children, profiles, low light) and FairFace validation (10,919 faces); Unknown = below 0.80 either way.

| Model | WASM 1 thread | Commons acc | FairFace acc | Women shown as men, 3 views (Commons / FairFace 2 views) | Men covered, same |
|---|---|---|---|---|---|
| ViT-B/16 int8 (before) | 970–1700 ms | 92.7 % | 95.0 % | 2.4 % / 3.1 % | 4.6 % / 6.9 % |
| MobileNetV3-Small 128 | 6 ms | 94.0 % | 94.0 % | 1.2 % / 2.1 % | 23.1 % / 12.2 % |
| **MobileNetV3-Large 128 (shipped)** | 18 ms | **95.7 %** | 94.7 % | **1.2 % / 2.3 %** | 15.4 % / 9.4 % |
| EdgeNeXt-XXS 160 (4.8 MB) | 20 ms | 93.5 % | 95.1 % | 2.4 % / 1.9 % | 15.4 % / 8.4 % |

End to end in Chrome (`worker.js?role=image` on all 366 Commons photos, the setting "hide women, strict"): 1 of 299
women shown (0.3 %; a motion-blurred face neither detector finds), 42 of 67 men shown (40 of 50 when only one person
is found; the rest have other people or faces in the frame, which strict mode covers). Before the half-size second look
for frames with nobody found, extreme close-ups were missed and 5 of 299 women were shown. p50 178 ms, p95 347 ms per
photo (up to 960 px, 4 threads, other jobs running). Person threshold 0.4 instead of 0.3 changed one image.

EdgeNeXt is better on FairFace (its training distribution) and a third of the size, but twice as likely to show a woman
on the Commons set (real web photos: hijab, children, profiles), so MobileNetV3-Large ships.

"Women shown as men" is the costly error when hiding women; "men covered" is the price (strict mode covers Unknown).
Other numbers from the same runs: int8 QDQ was 5–50 % *slower* than fp32 in this WASM build and lost accuracy
(MobileNetV3-Small int8: 53 %), so fp32 ships. Temperature scaling moved Unknown by about one point, so it was dropped.
Backbones timed but not trained: EfficientNet-B0 160 (43 ms), ConvNeXt-Atto 160 (51 ms), RepViT-M0.9 160 (50 ms),
MobileViTv2-050 160 (30 ms), ResNet-18 160 (105 ms).

## Develop

```sh
./fetch-assets.sh   # downloads vendor/ort and the detectors into models/ (gitignored), checks SHA-256;
                    # models/classifier.onnx is committed
npm test            # node --test, pure logic in lib/core.js
```

Load unpacked: `chrome://extensions` → Developer mode → Load unpacked → `blur-extension/`.
`./package.sh` builds `build/sitr-blur-extension-<version>.zip` for the Chrome Web Store.

In unpacked builds only, each overlay canvas carries its last detection as JSON in `data-sitr-blur` (people, faces,
categories, P(woman), milliseconds, scene cut), so page-side tests can read it. Store builds (with an `update_url`)
never write it, so pages can't learn who was classified as what.

## Limits

- Not covered: people the detector misses (small or far away, heavy occlusion), CSS background images, images inside
  shadow roots, SVG `<image>`, `<canvas>` players, and videos in a native `<video>` fullscreen (site players such as
  YouTube's are fine). Animations are sampled (four frames), not watched.
- Images are covered whole, not per person; the shape option applies to videos. The blur radius grows with the
  image's rendered size; pixel blocks and solid colour don't need to.
- A page can defeat the image cover (an inline `filter: none !important`, removing the sheet), as it can remove the
  video overlay. A public host name that resolves to a private address passes the private-host check.
- For images the page can't read, the cookie-less copy is trusted when its shape matches: a signed-in page that shows a
  portrait where an anonymous visitor gets a same-shaped placeholder is judged on the placeholder. An SVG is judged on
  its default view, not a `#fragment` view.
- The shared engine takes 24 waiting images from all tabs together; the rest are asked to come back in 2 s.
- Women/men accuracy: see the table above; lower on children (81–90 %), profiles and blurry frames.
- Each analysed image URL is downloaded a second time (the extension's requests don't share the page's cache entry).
  Images that need cookies stay covered unless the page's own copy is readable (same-origin or CORS).
- A newly appearing person can be visible for about one detection interval (~125–200 ms) before the cover.
- A page controls its own DOM and can remove the overlay or take the engine iframe's port; with "cover when
  unsure" on, a dead engine leaves the video covered, and a silent engine is recreated after 4 s.
- Silhouette masks and WebGPU are not used; both would be a later change.
