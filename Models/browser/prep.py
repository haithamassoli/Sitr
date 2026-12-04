#!/usr/bin/env python
"""Face crops for the browser classifier, cut the way blur-extension cuts them (common.py: YuNet 640 letterbox, the
largest face, lib/core.js faceCrop), then scored by the ViT teacher (dima806/fairface_gender_image_detection) for
distillation.

  Models/venv/bin/python Models/browser/prep.py
    -> Models/work/browser/{train,val}.npy   uint8 [N,224,224,3] crops (rows past `n` are unused)
       Models/work/browser/{train,val}.npz   n, gender (1 woman), age, race, row, teacher (logit female - male)
FairFace 1.25 (HuggingFaceM4/FairFace, CC BY 4.0) shards must be in Models/work/fairface/1.25/.
"""
import glob, io, os
from multiprocessing import Pool
import numpy as np, pyarrow.parquet as pq, torch
from PIL import Image
from common import WORK, crop, detector, faces

OUT = os.path.join(WORK, "browser")
S = 224
_det = None


def work(item):
    global _det
    _det = _det or detector()
    data, g, age, race = item
    img = np.asarray(Image.open(io.BytesIO(data)).convert("RGB"))
    f = faces(img, _det)
    if not f:
        return None
    c, side = crop(img, max(f, key=lambda b: b[2] * b[3]), S)
    return None if side < 32 else (c, g, age, race)  # dataset gender: 0 Male, 1 Female = our 1 woman


def items(paths):
    for p in paths:
        for batch in pq.ParquetFile(p).iter_batches(batch_size=256, columns=["image", "age", "gender", "race"]):
            b = batch.to_pydict()
            yield from ((im["bytes"], g, a, r) for im, g, a, r in zip(b["image"], b["gender"], b["age"], b["race"]))


def main():
    os.makedirs(OUT, exist_ok=True)
    from transformers import ViTForImageClassification
    dev = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    teacher = ViTForImageClassification.from_pretrained(
        "dima806/fairface_gender_image_detection", revision="a8e129dc622dafa08bd2ee2e0fd05759850ae14e").to(dev, torch.float16).eval()
    for split, pattern in [("val", "validation-*"), ("train", "train-*")]:
        paths = sorted(glob.glob(os.path.join(WORK, "fairface/1.25", pattern + ".parquet")))
        n = sum(pq.ParquetFile(p).metadata.num_rows for p in paths)
        arr = np.lib.format.open_memmap(os.path.join(OUT, f"{split}.npy"), "w+", np.uint8, (n, S, S, 3))
        meta = {k: [] for k in ("gender", "age", "race", "row")}
        k = 0
        with Pool(7) as pool:
            for row, r in enumerate(pool.imap(work, items(paths), chunksize=32)):
                if r is not None:
                    arr[k] = r[0]; k += 1
                    for key, v in zip(("gender", "age", "race", "row"), (*r[1:], row)):
                        meta[key].append(v)
                if row % 2000 == 0:
                    print(f"{split} crops {row}/{n} kept {k}", flush=True)
        arr.flush()
        tl = []
        with torch.no_grad():
            for i in range(0, k, 256):
                x = torch.from_numpy(np.ascontiguousarray(arr[i:min(k, i + 256)])).to(dev).permute(0, 3, 1, 2).half() / 127.5 - 1
                lg = teacher(pixel_values=x).logits.float().cpu().numpy()
                tl.extend((lg[:, 0] - lg[:, 1]).tolist())  # id2label 0 Female, 1 Male
                if i % 5120 == 0:
                    print(f"{split} teacher {i}/{k}", flush=True)
        np.savez(os.path.join(OUT, f"{split}.npz"), n=k, teacher=np.array(tl), **{m: np.array(v) for m, v in meta.items()})
        print(f"{split}: kept {k} of {n}", flush=True)


if __name__ == "__main__":
    main()
