#!/usr/bin/env python
"""Export untrained candidate backbones (speed only: latency does not depend on the weights) to ONNX fp32 and int8 QDQ,
for the WASM latency bench. -> Models/work/browser/arch/<arch>_<size>{,_int8}.onnx"""
import os, sys
import numpy as np, torch
from train import Net, augment
from common import WORK

OUT = os.path.join(WORK, "browser/arch")


def quantize(path, calib, size):
    from onnxruntime.quantization import CalibrationDataReader, QuantFormat, QuantType, quantize_static
    from onnxruntime.quantization.shape_inference import quant_pre_process
    pre = path.replace(".onnx", "_pre.onnx")
    quant_pre_process(path, pre)
    x = augment(torch.from_numpy(np.ascontiguousarray(calib)), size, False).numpy()

    class R(CalibrationDataReader):
        def __init__(self): self.it = iter([{"image": x[i:i + 1]} for i in range(len(x))])
        def get_next(self): return next(self.it, None)

    quantize_static(pre, path.replace(".onnx", "_int8.onnx"), R(), quant_format=QuantFormat.QDQ,
                    activation_type=QuantType.QUInt8, weight_type=QuantType.QInt8, per_channel=True)
    os.remove(pre)

CANDIDATES = [("mobilenetv3_large_100", 160), ("mobilenetv3_large_100", 128), ("mobilenetv3_small_100", 128),
              ("efficientnet_b0", 160), ("convnext_atto", 160), ("edgenext_xx_small", 160), ("repvit_m0_9", 160),
              ("resnet18", 160), ("mobilevitv2_050", 160)]
os.makedirs(OUT, exist_ok=True)
for arch, size in CANDIDATES:
    path = os.path.join(OUT, f"{arch}_{size}.onnx")
    if os.path.exists(path):
        continue
    net = Net(arch, pretrained=False).eval()
    torch.onnx.export(net, torch.zeros(1, 3, size, size), path, input_names=["image"], output_names=["logits"],
                      dynamic_axes={"image": {0: "n"}, "logits": {0: "n"}}, opset_version=17, dynamo=False)
    calib = (np.random.default_rng(0).random((16, 224, 224, 3)) * 255).astype(np.uint8)
    try:
        quantize(path, calib, size)
    except Exception as e:
        print("quantize failed", arch, e)
    print(arch, size, f"{os.path.getsize(path) / 1e6:.1f} MB", flush=True)
