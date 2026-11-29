import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULTS, normalizeSettings, siteEnabled, shouldHide, categoryFrom, iou, nms, decodeYolox, decodeYunet, faceCrop,
  fitRect, intersect, pad, Tracker, frameDiff, CUT_DIFF, imageCategories, imageFilter, isPublicHost,
} from "../lib/core.js";

const near = (a, b, eps = 1e-6) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < eps, `${a} vs ${b}`));

test("normalizeSettings keeps valid values and drops the rest", () => {
  assert.deepEqual(normalizeSettings(undefined), DEFAULTS);
  const s = normalizeSettings({ target: "men", shape: "star", intensity: 500, padding: -3, color: "red", strict: "yes", disabledSites: ["a.com", 3] });
  assert.equal(s.target, "men");
  assert.equal(s.shape, DEFAULTS.shape);
  assert.equal(s.intensity, 100);
  assert.equal(s.padding, 0);
  assert.equal(s.color, DEFAULTS.color);
  assert.equal(s.strict, DEFAULTS.strict);
  assert.deepEqual(s.disabledSites, ["a.com"]);
  assert.equal(siteEnabled(s, "a.com"), false);
  assert.equal(siteEnabled(s, "b.com"), true);
  assert.equal(siteEnabled({ ...s, enabled: false }, "b.com"), false);
});

test("shouldHide covers the chosen category, and unknown only in strict mode", () => {
  const s = (target, strict) => ({ target, strict });
  assert.equal(shouldHide("woman", s("women", false)), true);
  assert.equal(shouldHide("man", s("women", true)), false);
  assert.equal(shouldHide("unknown", s("women", true)), true);
  assert.equal(shouldHide("unknown", s("women", false)), false);
  assert.equal(shouldHide("man", s("men", false)), true);
  assert.equal(shouldHide("woman", s("men", false)), false);
  for (const c of ["woman", "man", "unknown"]) assert.equal(shouldHide(c, s("everyone", false)), true);
});

test("categoryFrom uses the 0.80 confidence rule", () => {
  assert.equal(categoryFrom(0.9), "woman");
  assert.equal(categoryFrom(0.1), "man");
  assert.equal(categoryFrom(0.5), "unknown");
  assert.equal(categoryFrom(0.79), "unknown");
});

test("iou, nms and intersect", () => {
  assert.equal(iou([0, 0, 2, 2], [0, 0, 2, 2]), 1);
  assert.equal(iou([0, 0, 1, 1], [2, 2, 1, 1]), 0);
  assert.ok(Math.abs(iou([0, 0, 2, 2], [1, 0, 2, 2]) - 1 / 3) < 1e-9);
  const kept = nms([{ box: [0, 0, 10, 10], score: 0.5 }, { box: [1, 1, 10, 10], score: 0.9 }, { box: [50, 50, 5, 5], score: 0.4 }], 0.45);
  assert.deepEqual(kept.map((d) => d.score), [0.9, 0.4]);
  assert.deepEqual(intersect([0, 0, 10, 10], [5, 5, 10, 10]), [5, 5, 5, 5]);
  assert.equal(intersect([0, 0, 1, 1], [5, 5, 1, 1]), null);
});

test("decodeYolox reads grid offsets per stride and keeps only persons", () => {
  const size = 32, rows = (32 / 8) ** 2 + (32 / 16) ** 2 + 1;
  const data = new Float32Array(rows * 85);
  // stride 8, cell (gx=1, gy=2) is row 9: centre offset 0.5, size exp(0)*8 = 8, obj 0.9 x person 0.9
  data.set([0.5, 0.5, 0, 0, 0.9, 0.9], 9 * 85);
  // stride 16 row: a confident non-person (class 1) must be ignored
  data.set([0, 0, 0, 0, 1, 0, 1], 17 * 85);
  const out = decodeYolox(data, size, 0.3);
  assert.equal(out.length, 1);
  near(out[0].box, [8, 16, 8, 8]);
  assert.ok(Math.abs(out[0].score - 0.81) < 1e-6);
});

test("decodeYunet combines cls and obj and decodes per stride", () => {
  const size = 32;
  const heads = {};
  for (const s of [8, 16, 32]) {
    const n = (size / s) ** 2;
    heads[`cls_${s}`] = new Float32Array(n);
    heads[`obj_${s}`] = new Float32Array(n);
    heads[`bbox_${s}`] = new Float32Array(n * 4);
  }
  heads.cls_16[3] = 0.81; // cell (1,1) at stride 16
  heads.obj_16[3] = 1;
  heads.bbox_16.set([0.5, 0.5, 0, 0], 12);
  const out = decodeYunet(heads, size, 0.7);
  assert.equal(out.length, 1);
  near(out[0].box, [16, 16, 16, 16]);
  assert.ok(Math.abs(out[0].score - 0.9) < 1e-6);
});

test("faceCrop is a 1.4x square clamped to the frame", () => {
  near(faceCrop([40, 40, 20, 10], 100, 100), [36, 31, 28, 28]);
  near(faceCrop([0, 0, 20, 20], 100, 100), [0, 0, 28, 28]);
  near(faceCrop([0, 0, 90, 90], 100, 60), [15, 0, 60, 60]);
});

test("fitRect handles contain, cover and fill; pad grows each side", () => {
  near(fitRect(1600, 900, 800, 600), [0, 75, 800, 450]);
  near(fitRect(1600, 900, 800, 600, "cover"), [-133.33333333333334, 0, 1066.6666666666667, 600]);
  near(fitRect(1600, 900, 800, 600, "fill"), [0, 0, 800, 600]);
  near(pad([10, 10, 100, 50], 10), [0, 5, 120, 60]);
});

test("Tracker matches, smooths, persists through a short dropout and expires", () => {
  const t = new Tracker();
  t.update([[0.1, 0.1, 0.2, 0.4]], 0);
  t.update([[0.12, 0.1, 0.2, 0.4]], 100);
  assert.equal(t.tracks.length, 1);
  near(t.tracks[0].rect, [0.11, 0.1, 0.2, 0.4]);
  assert.equal(t.tracks[0].hits, 2);
  t.update([], 100 + Tracker.PERSIST_MS);
  assert.equal(t.tracks.length, 1, "still held through the dropout");
  t.update([], 101 + Tracker.PERSIST_MS);
  assert.equal(t.tracks.length, 0);
});

test("Tracker does not expire tracks between results", () => {
  const t = new Tracker();
  t.update([[0, 0, 0.1, 0.1]], 0);
  assert.equal(t.tracks.length, 1, "no result for 10 s (pause, stall): the track is still there to cover");
  t.update([[0.5, 0.5, 0.1, 0.1]], 10_000);
  assert.equal(t.tracks.length, 1, "the next result expires it");
});

test("coverBox spans the smoothed box and the latest detection", () => {
  const t = new Tracker();
  t.update([[0.2, 0.1, 0.3, 0.6]], 0);
  t.update([[0.33, 0.1, 0.3, 0.6]], 100);
  const tr = t.tracks[0];
  near(tr.rect, [0.265, 0.1, 0.3, 0.6]);
  near(Tracker.coverBox(tr), [0.265, 0.1, 0.365, 0.6]);
});

test("faces attach to the smallest containing track; hiding is fast, revealing needs agreement", () => {
  const t = new Tracker();
  t.update([[0, 0, 1, 1], [0.4, 0.1, 0.2, 0.6]], 0);
  const [big, small] = t.tracks;
  t.assignFaces([[0.45, 0.12, 0.08, 0.1]], 0);
  assert.equal(small.face.box[0], 0.45);
  assert.equal(big.face, null);

  // Hide women, strict: "woman" and "unknown" are hidden categories (needed 1), "man" is shown (needed 3).
  assert.equal(small.category, "unknown");
  t.classified(small.id, 0, "woman", 1, 0.9, 10);
  assert.equal(small.category, "woman");
  assert.equal(small.verifiedAt, 10);
  t.classified(small.id, 0, "man", 3, 0.1, 20);
  t.classified(small.id, 0, "man", 3, 0.1, 30);
  assert.equal(small.category, "woman", "two contrary results do not reveal");
  t.classified(small.id, 0, "man", 3, 0.1, 40);
  assert.equal(small.category, "man");
  t.classified(small.id, 0, "unknown", 1, 0.5, 50);
  assert.equal(small.category, "unknown", "one uncertain result hides again in strict mode");
});

test("a scene cut forgets categories and drops replies for the old generation", () => {
  const t = new Tracker();
  t.update([[0.1, 0.1, 0.3, 0.6]], 0);
  const tr = t.tracks[0];
  for (let i = 0; i < 3; i++) t.classified(tr.id, 0, "man", 3, 0.05, i);
  assert.equal(tr.category, "man");
  t.cut();
  assert.equal(tr.category, "unknown");
  assert.equal(tr.gen, 1);
  for (let i = 0; i < 3; i++) t.classified(tr.id, 0, "man", 3, 0.05, i); // replies cropped before the cut
  assert.equal(tr.category, "unknown");
  t.classified(tr.id, 1, "woman", 1, 0.95, 5);
  assert.equal(tr.category, "woman");
});

test("frameDiff separates a cut from a near-identical frame", () => {
  const a = new Uint8ClampedArray(32 * 32 * 4).fill(40);
  const b = a.map((v, i) => (i % 4 === 3 ? 255 : v + 3));
  const c = a.map((v, i) => (i % 4 === 3 ? 255 : 200));
  assert.ok(frameDiff(a, b) < CUT_DIFF);
  assert.ok(frameDiff(a, c) > CUT_DIFF);
});

test("people crossing lose their categories instead of swapping them", () => {
  const t = new Tracker();
  t.update([[0.2, 0.2, 0.2, 0.6], [0.4, 0.2, 0.2, 0.6]], 0);
  const [a, b] = t.tracks;
  t.classified(a.id, 0, "woman", 1, 0.9, 0);
  for (let i = 0; i < 3; i++) t.classified(b.id, 0, "man", 3, 0.1, i);
  t.update([[0.25, 0.2, 0.2, 0.6], [0.35, 0.2, 0.2, 0.6]], 100); // approaching, still unambiguous
  assert.equal(a.category, "woman");
  assert.equal(t.tracks.length, 2);
  t.update([[0.29, 0.2, 0.2, 0.6], [0.31, 0.2, 0.2, 0.6]], 200); // overlapping: either box fits either track
  assert.equal(a.category, "unknown");
  assert.equal(b.category, "unknown");
});

test("imageCategories: faces give categories, faceless people are unknown, faces outside every box still count", () => {
  const persons = [[0, 0, 100, 300], [200, 0, 100, 300], [400, 0, 100, 300]];
  const faces = [{ box: [30, 10, 40, 40], category: "woman" }, { box: [230, 10, 40, 40], category: "man" }, { box: [700, 10, 40, 40], category: "unknown" }];
  assert.deepEqual(imageCategories(persons, faces), ["woman", "man", "unknown", "unknown"]);
  assert.deepEqual(imageCategories([], []), []);
  assert.deepEqual(imageCategories([[0, 0, 500, 500]], [{ box: [10, 10, 20, 20], category: "man" }, { box: [300, 10, 20, 20], category: "woman" }]), ["man", "woman"]);
});

test("imageFilter follows the cover style", () => {
  assert.equal(imageFilter({ style: "blur", intensity: 60 }), "blur(28px)");
  assert.equal(imageFilter({ style: "solid", intensity: 60 }), "url(#sitr-blur-solid)");
  assert.equal(imageFilter({ style: "pixelate", intensity: 60 }), "url(#sitr-blur-pixels)");
});

test("isPublicHost keeps the engine off loopback, private and local hosts", () => {
  for (const h of ["i.ytimg.com", "upload.wikimedia.org", "8.8.8.8", "[2606:4700::1111]", "172.32.0.1"]) assert.equal(isPublicHost(h), true, h);
  for (const h of ["localhost", "a.localhost", "printer.local", "router", "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1",
    "169.254.169.254", "100.64.0.1", "0.0.0.0", "[::1]", "[fd00::1]", "[fe80::1]", "[fec0::1]", "[::ffff:127.0.0.1]", "metadata.google.internal"]) {
    assert.equal(isPublicHost(h), false, h);
  }
});
