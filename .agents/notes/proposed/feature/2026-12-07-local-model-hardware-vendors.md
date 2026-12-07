# Agent Note: Local model hardware vendors and NPU detection

Status: proposed

English | [中文](2026-12-07-local-model-hardware-vendors.zh.md)

## Problem

Local Models groups models only by purpose. Hardware partners want the chat models tuned for their hardware to be findable, and asked for four vendor categories (AMD, NVIDIA, Intel, Apple) beside a default category that holds today's models. The catalog has no vendor dimension: every chat model is one GGUF that runs through Metal, CUDA, Vulkan or CPU. Team measurements on AMD Ryzen AI machines (Radeon 890M, llama.cpp, Vulkan) found that Qwen3.5 Q4_0 generates 8–10% faster than Q4_K_M, and that Qwen3.6 35B A3B IQ4_XS reaches about 25 tok/s. Neither model is in the catalog.

These machines also have an NPU (AMD XDNA 2, Intel AI Boost, Apple Neural Engine). Cherry Studio never uses an NPU, and the page gives no sign that it saw one.

## Proposal

**Catalog.** Add three chat bundles as ordinary, downloadable catalog entries on every platform. Each has a pinned revision, sha256, Hugging Face / hf-mirror / ModelScope sources and the F16 projector, like the existing Qwen entries:

- `qwen3.5-4b-q4_0`: `unsloth/Qwen3.5-4B-GGUF`, `Qwen3.5-4B-Q4_0.gguf`, 2,583,221,408 bytes.
- `qwen3.5-9b-q4_0`: `unsloth/Qwen3.5-9B-GGUF`, `Qwen3.5-9B-Q4_0.gguf`, 5,379,417,312 bytes.
- `qwen3.6-35b-a3b-iq4_xs`: `unsloth/Qwen3.6-35B-A3B-GGUF`, `Qwen3.6-35B-A3B-UD-IQ4_XS.gguf`, 17,730,509,792 bytes.

A bundle may declare `tunedFor: 'amd' | 'nvidia' | 'intel' | 'apple'` when a team measurement backs the claim. The three new bundles declare `amd`; no existing bundle declares a vendor. Fit ratings keep the four tiers and the existing memory rules; a vendor tag never raises a rating.

**Vendor filter.** The merged filter menu gains a hardware group above the download-state group: Recommended (default), AMD, NVIDIA, Intel, Apple. It affects only chat models. Recommended lists chat models without `tunedFor`, and a vendor lists the chat models tuned for it. A vendor with none shows a short explanation that the Recommended models run on that hardware too. The trigger names both active filters, for example "AMD · Downloaded". Search still spans every chat model, like the incompatible-model reveal.

**This machine.** `local_model.list` reports `host.gpuVendor`, the vendor of the GPU the chat runtime uses: Apple on Apple-silicon Metal, otherwise the vendor of the adapter `readGpuName` selects. A CPU-only machine with an integrated GPU still reports that adapter's vendor. The matching vendor entry is marked "This machine". Other vendors stay browsable, and their models keep the ordinary fit rating and download button, because they run anywhere llama.cpp does.

**NPU.** `local_model.list` reports `host.npu`, the device name when one is present:

- Windows: the PnP devices of class `ComputeAccelerator`.
- Linux: `/sys/class/accel` devices bound to `amdxdna` or `intel_vpu`.
- macOS: the Neural Engine on Apple silicon.

The host popover shows it as "Detected, not enabled". Nothing routes inference to it. Detection is cached per run, and a failure leaves the row out.

## Alternatives considered

- Placeholder "planned" cards with no download: rejected by product. Every card must be a real, downloadable catalog entry.
- Infer vendor from quantization (Q4_0 = AMD): Q4_0 is not AMD-specific. Only a measurement justifies a tag.
- Disable downloads in non-host vendor tabs: the models run on every backend, and the fit rating already reflects this machine's memory.
- Show the NPU as a selectable engine: there is no NPU runtime. Partner messaging on NPU versus iGPU speed is still open, so the wording stays "not enabled" without a comparison.
- Two-tier ratings: kept at four tiers by product decision, matching the existing Spec.

## Acceptance criteria

- AC1 — The catalog contains the three AMD-tuned chat bundles with pinned revisions, sha256, sizes and three download sources each, and they download, verify and report fit like other chat models. (verification: unit)
- AC2 — The filter menu offers Recommended, AMD, NVIDIA, Intel and Apple for chat models. Recommended lists the untagged models, AMD lists the three tuned models, an empty vendor explains that Recommended models run there, and search finds models in every vendor. (verification: renderer + Electron)
- AC3 — The vendor of the GPU the chat runtime uses is marked "This machine", and other vendors' models keep their normal rating and download action. (verification: unit + renderer)
- AC4 — When an NPU is present, the host popover lists it as "Detected, not enabled". It is omitted when absent or when detection fails, and no inference path uses it. (verification: unit + renderer + Electron)

## Risks

- Tuning claims age: a new llama.cpp release can erase the Q4_0 advantage. The tag needs re-measurement when the pinned engine changes.
- The 35B model needs about 18 GB of weights. On most machines it rates Incompatible and stays hidden in Recommended, but it is visible under AMD by design.
- Windows NPU detection depends on the vendor driver registering the `ComputeAccelerator` class. Older drivers may not, and the row is then omitted.
- Duplicate names: the Q4_0 cards share names with the Q4_K_M cards. The quantization chip is the only distinction.
- "Recommended" names both the default vendor group and the top fit tier. The group label follows the partner's wording; if users confuse the two, rename the group rather than the tier.
