# Silero VAD weights

`silero_vad_16k.safetensors` holds the 16 kHz branch of [Silero VAD v6.3](https://github.com/snakers4/silero-vad/tree/v6.3), copied unchanged from [`src/silero_vad/data`](https://github.com/snakers4/silero-vad/blob/v6.3/src/silero_vad/data/silero_vad_16k.safetensors).

- SHA-256: `64cf7fecff23d5f1c4053940a94290b21959efae78b32b6e535f69758591797d`
- License: MIT, in `LICENSE`; copyright 2020-present Silero Team.

[SileroVad.ts](../../../src/main/ai/voice/SileroVad.ts) runs the network and follows the upstream [reference implementation](https://github.com/snakers4/silero-vad/blob/v6.3/src/silero_vad/tinygrad_model.py). Its unit test compares the output with values from the official ONNX model of the same release. When updating the weights, regenerate those values from the matching ONNX file.
