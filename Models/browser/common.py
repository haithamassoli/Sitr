"""Shared by the browser-classifier scripts: YuNet face crops exactly as blur-extension cuts them."""
import os
import cv2, numpy as np
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
WORK = os.path.join(ROOT, "Models/work")
YUNET = os.path.join(ROOT, "blur-extension/models/yunet.onnx")


def detector():
    return cv2.FaceDetectorYN.create(YUNET, "", (640, 640), 0.7, 0.3)


def faces(img, det):
    """RGB uint8 -> face boxes [x,y,w,h] in image pixels. Letterboxed into 640x640 with black, as worker.js does."""
    h, w = img.shape[:2]
    r = 640 / max(w, h)
    canvas = np.zeros((640, 640, 3), np.uint8)
    canvas[: round(h * r), : round(w * r)] = cv2.resize(img, (round(w * r), round(h * r)), interpolation=cv2.INTER_AREA)
    _, f = det.detect(cv2.cvtColor(canvas, cv2.COLOR_RGB2BGR))
    return [] if f is None else [[v / r for v in x[:4]] for x in f]


def face_crop(box, w, h):  # lib/core.js faceCrop
    side = min(max(box[2], box[3]) * 1.4, w, h)
    x = min(max(box[0] + box[2] / 2 - side / 2, 0), w - side)
    y = min(max(box[1] + box[3] / 2 - side / 2, 0), h - side)
    return x, y, side


def crop(img, box, size):
    x, y, side = face_crop(box, img.shape[1], img.shape[0])
    return np.asarray(Image.fromarray(img).crop((x, y, x + side, y + side)).resize((size, size), Image.BILINEAR)), side
