models/classifier.onnx — provenance and notices
================================================

Trained in this repository (`Models/browser/prep.py`, `train.py`); weights are part of Sitr and share its licence.

- Architecture and initial weights: `timm/mobilenetv3_large_100.ra_in1k` (Ross Wightman, Apache License 2.0).
- Training data: FairFace 1.25 (Kärkkäinen, K. & Joo, J., "FairFace: Face Attribute Dataset for Balanced Race, Gender,
  and Age", WACV 2021), https://github.com/joojs/fairface, mirror https://huggingface.co/datasets/HuggingFaceM4/FairFace.
  Attribution as required by CC BY 4.0: FairFace © Kimmo Kärkkäinen and Jungseock Joo, licensed under
  https://creativecommons.org/licenses/by/4.0/. The dataset is not redistributed.
- Teacher for distillation: `dima806/fairface_gender_image_detection` (ViT-B/16, Apache License 2.0); notices in
  `LICENSE-fairface-gender.txt`. Only its output probabilities on FairFace crops were used.
- Input: 128x128 RGB face crop (YuNet face box, 1.4x square, `lib/core.js` faceCrop), 0-255, normalised in the graph.
  Output `logits` [woman, man]; P(woman) = sigmoid(l0 - l1); below 0.80 either way is Unknown.
