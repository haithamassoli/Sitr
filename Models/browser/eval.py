#!/usr/bin/env python
"""Accuracy of ONNX gender classifiers on the Commons set and FairFace validation, with blur-extension's crop rule.

  Models/venv/bin/python Models/browser/eval.py <model.onnx> [...]   (ViT models named gender*.onnx take v/127.5-1;
                                                                      the others take raw 0-255 RGB, normalised in-graph)
Commons: Bench/labels/faces-commons.json images (Bench/download.py), kept only with exactly one YuNet face >= 32 px.
FairFace: Models/work/browser/val.npy from prep.py. Unknown = max(P) < 0.80. P(woman) = sigmoid(logit0 - logit1).
"""
import json, os, sys
import numpy as np, onnxruntime as ort
from PIL import Image
from common import ROOT, WORK, crop, detector, faces

THR = 0.80


def commons():
    lab = json.load(open(os.path.join(ROOT, "Bench/labels/faces-commons.json")))
    det, out = detector(), []
    for e in lab["images"]:
        p = os.path.join(ROOT, "Bench/data/faces", e["file"])
        if not os.path.exists(p):
            continue
        img = np.asarray(Image.open(p).convert("RGB"))
        if "darken" in e:
            img = (255 * (img / 255) ** e["darken"]["gamma"] * e["darken"]["gain"]).clip(0, 255).astype(np.uint8)
        f = faces(img, det)
        if len(f) != 1:
            continue
        if min(f[0][2], f[0][3]) < 32:  # worker.js: a face under 32 px is Unknown without classifying
            continue
        c, _ = crop(img, f[0], 256)
        b = f[0]
        wide, _ = crop(img, [b[0] - b[2] * 0.125, b[1] - b[3] * 0.125, b[2] * 1.25, b[3] * 1.25], 256)
        tags = e["persons"][0].get("tags") or ["general"]
        out.append((c, e["persons"][0]["category"] == "woman", tags, wide))
    return out


def fairface():
    m = np.load(os.path.join(WORK, "browser/val.npz"))
    x = np.load(os.path.join(WORK, "browser/val.npy"), mmap_mode="r")[: int(m["n"])]
    return [(x[i], bool(m["gender"][i]), ["child" if m["age"][i] <= 2 else "adult"]) for i in range(len(x))]


def p_woman(path, imgs):
    s = ort.InferenceSession(path, providers=["CPUExecutionProvider"])
    inp = s.get_inputs()[0]
    size = inp.shape[2] if isinstance(inp.shape[2], int) else 224
    vit = os.path.basename(path).startswith("gender")
    out = []
    for i in range(0, len(imgs), 64):
        b = np.stack([np.asarray(Image.fromarray(c).resize((size, size), Image.BILINEAR)) for c in imgs[i:i + 64]])
        x = b.transpose(0, 3, 1, 2).astype(np.float32)
        x = x / 127.5 - 1 if vit else x
        lg = s.run(None, {inp.name: x})[0]
        out.append(1 / (1 + np.exp(lg[:, 1] - lg[:, 0])))
    return np.concatenate(out)


def agree(ps):
    """worker.js faceCategory: a category only when every view gives the same confident one, else Unknown (None)."""
    cats = [np.where(p >= THR, 1, np.where(1 - p >= THR, 0, -1)) for p in ps]
    same = np.all([c == cats[0] for c in cats], axis=0) & (cats[0] >= 0)
    return np.where(same, cats[0], -1)


def report(name, rows, p):
    y = np.array([r[1] for r in rows])
    unknown = np.maximum(p, 1 - p) < THR
    right = (p >= 0.5) == y
    wrong_shown = (~unknown) & (~right)
    line = f"  {name:9s} n={len(y):5d} acc={right.mean():.1%} unknown={unknown.mean():.1%} wrong(non-unknown)={wrong_shown.sum() / max(1, (~unknown).sum()):.1%}"
    tags = sorted({t for r in rows for t in r[2]})
    line += "  " + " ".join(f"{t}={np.mean([right[i] for i, r in enumerate(rows) if t in r[2]]):.1%}" for t in tags)
    print(line)
    return {"acc": float(right.mean()), "unknown": float(unknown.mean())}


if __name__ == "__main__":
    sets = {"commons": commons(), "fairface": fairface()}
    for path in sys.argv[1:]:
        print(os.path.basename(path), f"{os.path.getsize(path) / 1e6:.1f} MB")
        for k, rows in sets.items():
            p = p_woman(path, [r[0] for r in rows])
            report(k, rows, p)
            # Image policy (three views must agree). "women shown" = a woman given the category man: the costly error
            # when hiding women. "men hidden" = a man not confidently man (Unknown or woman): covered in strict mode.
            views = [p, p_woman(path, [r[0][:, ::-1] for r in rows])]
            if k == "commons":
                views.append(p_woman(path, [r[3] for r in rows]))
            y = np.array([r[1] for r in rows])
            single = np.where(p >= THR, 1, np.where(1 - p >= THR, 0, -1))
            multi = agree(views)
            for label, c in (("1 view", single), (f"{len(views)} views", multi)):
                print(f"    {label:8s} women shown {np.mean(c[y] == 0):.2%}  men hidden {np.mean(c[~y] != 0):.1%}  women hidden {np.mean(c[y] != 0):.1%}")
