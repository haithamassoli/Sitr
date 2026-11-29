#!/usr/bin/env python
"""Train a small CPU-friendly gender classifier for blur-extension on FairFace face crops (prep.py), distilled from the
ViT teacher, then export ONNX fp32 (static int8 QDQ was slower in ORT Web's WASM build and lost accuracy: README.md).

  Models/venv/bin/python Models/browser/train.py --arch mobilenetv3_large_100.ra_in1k --size 160 --epochs 12 --name mnv3l160
    -> Models/work/browser/<name>.onnx
ONNX contract: input `image` float32 [N,3,S,S] raw RGB 0-255 (normalisation in-graph), output `logits` [N,2] =
[woman, man] (worker.js: P(woman) = sigmoid(l0 - l1)). Backbones: timm ImageNet-1k weights (Apache-2.0).
"""
import argparse, math, os, time
import numpy as np, timm, torch, torch.nn.functional as F
from common import WORK

OUT = os.path.join(WORK, "browser")


class Net(torch.nn.Module):
    def __init__(self, arch, pretrained=True):
        super().__init__()
        self.m = timm.create_model(arch, pretrained=pretrained, num_classes=2)
        cfg = self.m.pretrained_cfg
        self.register_buffer("mean", torch.tensor(cfg["mean"]).view(1, 3, 1, 1) * 255)
        self.register_buffer("std", torch.tensor(cfg["std"]).view(1, 3, 1, 1) * 255)

    def forward(self, x):  # raw 0-255
        return self.m((x - self.mean) / self.std)


def augment(x, size, train):
    """x uint8 [B,224,224,3] on device -> float [B,3,size,size] 0-255. Train: random scale/shift/flip, light, grey, blur."""
    x = x.permute(0, 3, 1, 2).float()
    b = x.shape[0]
    if not train:
        return F.interpolate(x, size=(size, size), mode="bilinear", antialias=True, align_corners=False)
    s = torch.empty(b, device=x.device).uniform_(0.8, 1.05)        # crop scale (1 = the crop rule's framing)
    tx, ty = (torch.empty(b, device=x.device).uniform_(-0.08, 0.08) for _ in range(2))
    flip = torch.where(torch.rand(b, device=x.device) < 0.5, -1.0, 1.0)
    rot = torch.empty(b, device=x.device).uniform_(-0.15, 0.15)
    theta = torch.zeros(b, 2, 3, device=x.device)
    theta[:, 0, 0] = s * torch.cos(rot) * flip; theta[:, 0, 1] = -s * torch.sin(rot); theta[:, 0, 2] = tx
    theta[:, 1, 0] = s * torch.sin(rot) * flip; theta[:, 1, 1] = s * torch.cos(rot); theta[:, 1, 2] = ty
    if size * 2 < x.shape[-1]:  # keep grid_sample from aliasing on a big downscale
        x = F.interpolate(x, size=(size * 2, size * 2), mode="bilinear", antialias=True, align_corners=False)
    grid = F.affine_grid(theta, (b, 3, size, size), align_corners=False)
    x = F.grid_sample(x, grid, mode="bilinear", padding_mode="reflection", align_corners=False) / 255
    gamma = torch.exp(torch.empty(b, 1, 1, 1, device=x.device).uniform_(-0.5, 0.9))   # dark frames up to gamma ~2.5
    gain = torch.empty(b, 1, 1, 1, device=x.device).uniform_(0.35, 1.15)
    x = (x.clamp(1e-4, 1) ** gamma) * gain
    c = torch.empty(b, 1, 1, 1, device=x.device).uniform_(0.7, 1.3)
    x = (x - x.mean((1, 2, 3), keepdim=True)) * c + x.mean((1, 2, 3), keepdim=True)
    grey = torch.rand(b, 1, 1, 1, device=x.device) < 0.15
    x = torch.where(grey, x.mean(1, keepdim=True).expand_as(x), x)
    blur = torch.rand(b, device=x.device) < 0.2                    # soft video frames / upscaled thumbnails
    if blur.any():
        small = F.interpolate(x[blur], scale_factor=0.4, mode="bilinear", antialias=True)
        x[blur] = F.interpolate(small, size=(size, size), mode="bilinear")
    return (x.clamp(0, 1) * 255)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--arch", default="mobilenetv3_large_100.ra_in1k")
    ap.add_argument("--size", type=int, default=160)
    ap.add_argument("--epochs", type=int, default=12)
    ap.add_argument("--batch", type=int, default=128)
    ap.add_argument("--lr", type=float, default=1e-3)
    ap.add_argument("--kd", type=float, default=0.5, help="weight of the teacher KL term (0 = labels only)")
    ap.add_argument("--name", required=True)
    ap.add_argument("--split", default="train", help="prep.py output to train on (val only for a smoke test)")
    ap.add_argument("--limit", type=int, default=0)
    a = ap.parse_args()
    torch.manual_seed(0); np.random.seed(0)
    dev = torch.device("mps" if torch.backends.mps.is_available() else "cpu")

    meta = np.load(os.path.join(OUT, f"{a.split}.npz"))
    n = a.limit or int(meta["n"])
    X = np.load(os.path.join(OUT, f"{a.split}.npy"), mmap_mode="r")
    y = torch.tensor(meta["gender"][:n], dtype=torch.long)
    t = torch.tensor(meta["teacher"][:n], dtype=torch.float32)
    idx = np.random.permutation(n)
    hold, tr = idx[:min(2000, n // 5)], idx[min(2000, n // 5):]
    Xh = torch.from_numpy(np.ascontiguousarray(X[np.sort(hold)])).to(dev)
    yh = y[np.sort(hold)].to(dev)

    net = Net(a.arch).to(dev)
    opt = torch.optim.AdamW(net.parameters(), lr=a.lr, weight_decay=0.05)
    steps = a.epochs * (len(tr) // a.batch)
    warm = len(tr) // a.batch
    sched = torch.optim.lr_scheduler.LambdaLR(opt, lambda i: min(1, (i + 1) / warm) * 0.5 * (1 + math.cos(math.pi * min(i, steps) / steps)))
    T = 2.0
    best, best_path = 0, os.path.join(OUT, f"{a.name}.pt")
    print(f"{a.name}: {a.arch} @{a.size}, {len(tr)} train, {len(hold)} holdout, {sum(p.numel() for p in net.parameters()) / 1e6:.2f} M params")
    for ep in range(a.epochs):
        net.train(); t0 = time.time(); np.random.shuffle(tr); tot = 0
        for i in range(len(tr) // a.batch):
            j = np.sort(tr[i * a.batch:(i + 1) * a.batch])
            xb = augment(torch.from_numpy(np.ascontiguousarray(X[j])).to(dev), a.size, True)
            yb, tb = y[j].to(dev), t[j].to(dev)
            out = net(xb)
            loss = F.cross_entropy(out, 1 - yb, label_smoothing=0.05)          # class 0 = woman
            if a.kd:
                pt = torch.sigmoid(tb / T)
                soft = torch.stack([pt, 1 - pt], 1)
                loss = (1 - a.kd) * loss + a.kd * T * T * F.kl_div(F.log_softmax(out / T, 1), soft, reduction="batchmean")
            opt.zero_grad(set_to_none=True); loss.backward(); opt.step(); sched.step()
            tot += loss.item()
        net.eval(); correct = 0
        with torch.no_grad():
            for k in range(0, len(Xh), 256):
                correct += (net(augment(Xh[k:k + 256], a.size, False)).argmax(1) == 1 - yh[k:k + 256]).sum().item()
        acc = correct / len(Xh)
        print(f"epoch {ep + 1}/{a.epochs} loss {tot / (i + 1):.4f} holdout {acc:.2%} {time.time() - t0:.0f}s", flush=True)
        if acc >= best:
            best = acc; torch.save(net.state_dict(), best_path)

    net = Net(a.arch, pretrained=False); net.load_state_dict(torch.load(best_path, map_location="cpu")); net.eval()
    onnx_path = os.path.join(OUT, f"{a.name}.onnx")
    torch.onnx.export(net, torch.zeros(1, 3, a.size, a.size), onnx_path, input_names=["image"], output_names=["logits"],
                      dynamic_axes={"image": {0: "n"}, "logits": {0: "n"}}, opset_version=17, dynamo=False)
    print("best holdout", f"{best:.2%}", onnx_path)


if __name__ == "__main__":
    main()
