# Agent Note: Create an agent with a local chat model

Status: proposed

English | [中文](2026-11-30-local-model-agent-setup.zh.md)

## Problem

People setting up an offline agent need to find weights that fit their machine, obtain the matching inference runtime, and select the same model in the agent wizard. An interrupted installation can leave the weights on disk while the runtime or a shard is missing. [Issue #20674](https://github.com/CherryHQ/cherry-studio/issues/20674) tracks hardware-aware local inference. The Apple Silicon chat provider and agent tool loop are already under development in [#21882](https://github.com/CherryHQ/cherry-studio/pull/21882).

## Proposal

Start from Settings → Local Models. Each text model gets a localized sentence describing a use case, a fit rating for this machine and the remaining download size. “Deploy and create agent” installs the missing artifacts. “Use model” opens the same wizard immediately for a ready model. Pass the enabled provider model ID to the existing wizard. The user can change it and must submit the form to create the agent.

Evaluate LFM2.5-1.2B-Instruct Q4_K_M for CPU-only simple tool tasks, Qwen3.5-4B Q4_K_M for a first local Q&A agent, Gemma 4 E4B IT Q4_0 for structured tool inputs, Qwen3.5-9B Q4_K_M for document follow-ups, gpt-oss-20b MXFP4 for reasoning with tools, and Qwen3.8-Flash-Next IQ4_NL for multi-step work on a large-memory workstation. Bind each configuration to the actual model revision, quantization, backend and context. Enable deployment after verifying artifact distribution, engine support, message formatting and a complete tool round trip.

Probe a small byte range of the same missing GGUF file in parallel on Hugging Face, hf-mirror and ModelScope. Prefer the reachable source with the shortest time to the first valid payload byte after redirects. Pin each source revision and the shared digest for each file. Apply the order to the installation and fall back on failure. The installer owns cancellation, digest verification and publishing complete files. Reuse verified files on retry.

Rate each configuration against available memory and measured agent performance. Track main memory and dedicated VRAM separately, and count unified memory once. Include weights, context cache and runtime buffers. Check installation disk space independently. A green thumbs-up means Recommended, a yellow horizontal line means Usable, a red exclamation mark means Incompatible, and a gray circled question mark means Unverified. Show the localized label beside its icon. Use shared semantic colors and test both themes.

For initial calibration, reserve at least 20% of each available memory pool for a recommendation. Target a median resident-model time to first token of at most five seconds and generation of at least ten tokens per second over three runs with a representative agent prompt. Measure cold loading separately. Usable configurations complete the tool task with less headroom or slower responses. Check viable shorter contexts and CPU fallback before declaring incompatibility. Missing measurements remain unverified. Record the hardware, OS, driver, engine revision, context, memory and task outcomes behind each recommendation.

## Alternatives considered

A free-memory percentage alone misses unsupported backends, long prompts and malformed tool calls. Region ordering alone misses large differences between individual CDN routes. Starting an agent silently would discard the user's opportunity to configure its name and tools. Reuse the disk-backed installer, the provider registry and the existing creation form to keep these decisions with their current owners.

## Acceptance criteria

- AC1 — Each catalog candidate has one localized use-case sentence, the remaining download size and the specified icon and text for its current fit classification in light and dark themes (verification: renderer; owner: settings UI)
- AC2 — The first reachable valid GGUF payload from the lowest-latency route wins; errors and wrong content fall through, cancellation stops outstanding probes and downloads, and all required files pass digest checks before setup completes (verification: unit; owner: model installer)
- AC3 — One click on a new or installed model opens exactly one creation wizard with the eligible local model selected. Cancelling creates no agent, changing the selection persists the user's choice, and unrelated downloads never open a wizard (verification: Electron; owner: agent creation)
- AC4 — Partial installations, missing runtimes, restarts and concurrent windows reconcile with disk state. The ready action becomes available only when the model can be selected and used (verification: Electron; owner: local model service)
- AC5 — Fit evaluation distinguishes unavailable hardware data from known incompatibility, budgets shared memory only once, and uses the backend and context actually selected for inference (verification: unit; owner: hardware fit)
- AC6 — Packaged builds complete offline tool invocation and follow-up on Apple Silicon Metal and on Windows and Linux x64 for NVIDIA CUDA, AMD discrete GPUs, AMD integrated GPUs and CPU-only execution. Record each platform separately and validate candidate models before recommending them (verification: packaged artifact; owner: desktop runtime)

## Risks

Short throughput benchmarks can hide long-prompt latency and model-specific tool errors. Reproduce public measurements with the packaged runtime and an actual agent task. Candidate revisions may differ between mirrors, especially for sharded weights. Bind every shard to its own expected digest. Reconcile the open macOS implementation with current agent and model interfaces before exposing its runtime through this setup flow.
