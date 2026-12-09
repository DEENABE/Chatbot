import test from 'node:test';
import assert from 'node:assert/strict';
import {
  contextCapForVram,
  parseNvidiaSmi,
  parseNvidiaSmiLive,
  parseWindowsAdapters,
  getHardwareProfile,
  getCachedHardwareProfile,
  getGpuProfile,
  inferencePlanForHardware,
  accelerationForResidency,
  observeResidency,
  modelArchitecture,
  describeOffload,
  noteGpuOffloadFailure,
  resetGpuOffloadFailures,
} from './gpuProfile.js';
const GiB = 1024 ** 3;
const host = {
  totalMemory: 16 * GiB,
  freeMemory: 10 * GiB,
  cpus: Array.from({ length: 8 }, () => ({ model: 'Fixture CPU' })),
  parallelism: 8,
};
const noGpu = async () => ({ status: 1, stdout: '' });
const nvidia = async (file) => ({
  status: file === 'nvidia-smi' ? 0 : 1,
  stdout: file === 'nvidia-smi' ? 'RTX 3050, 6144\n' : '',
});

test('VRAM context hints cover small and large cards and never grant unlimited no-GPU context', () => {
  assert.equal(contextCapForVram(2048), 2048);
  assert.equal(contextCapForVram(4096), 4096);
  assert.equal(contextCapForVram(6144), 8192);
  assert.equal(contextCapForVram(8192), 16384);
  assert.equal(contextCapForVram(12288), 32768);
  assert.equal(contextCapForVram(0), 4096);
});

test('parses nvidia-smi csv output', () => {
  assert.deepEqual(parseNvidiaSmi('NVIDIA GeForce RTX 3050 6GB Laptop GPU, 6144\n'), {
    name: 'NVIDIA GeForce RTX 3050 6GB Laptop GPU',
    vramMiB: 6144,
  });
  assert.equal(parseNvidiaSmi(''), null);
  assert.equal(parseNvidiaSmi('GPU, N/A'), null);
  assert.equal(parseNvidiaSmi('GPU, -1'), null);
  assert.equal(parseNvidiaSmi('GPU, 6144garbage'), null);
  assert.deepEqual(parseNvidiaSmi('NVIDIA, Fixture GPU, 6144'), {
    name: 'NVIDIA, Fixture GPU',
    vramMiB: 6144,
  });
});

test('detects NVIDIA asynchronously but never claims adapter presence proves GPU inference', async () => {
  const profile = await getHardwareProfile({
    run: nvidia,
    env: {},
    platform: 'win32',
    ...host,
    residency: [],
  });
  assert.equal(profile.adapterDetected, true);
  assert.equal(profile.gpus[0].vramMiB, 6144);
  assert.deepEqual(profile.acceleration, {
    mode: 'unknown',
    verified: false,
    source: 'unverified',
  });
  const plan = inferencePlanForHardware(profile, { contextWindow: 32768, modelSizeBytes: 3 * GiB });
  assert.equal(plan.options.num_ctx, 8192);
  assert.equal(plan.options.num_gpu, undefined);
  assert.equal(plan.options.num_thread, 6);
  assert.equal(plan.mode, 'unknown');
});

test('missing drivers, AMD and Intel inventory use a safe CPU plan instead of assuming CUDA support', async () => {
  const adapters = JSON.stringify([
    { Name: 'AMD Radeon RX 7800 XT', AdapterRAM: 4 * GiB },
    { Name: 'Intel Iris Xe Graphics', AdapterRAM: GiB },
  ]);
  const run = async (file, args, options) => {
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.equal(options.timeout, 4000);
    return { status: file === 'nvidia-smi' ? 1 : 0, stdout: file === 'nvidia-smi' ? '' : adapters };
  };
  const profile = await getHardwareProfile({
    run,
    env: {},
    platform: 'win32',
    ...host,
    residency: [],
  });
  assert.deepEqual(
    profile.gpus.map((gpu) => gpu.vendor),
    ['amd', 'intel'],
  );
  assert.equal(profile.gpus[1].integrated, true);
  assert.equal(profile.gpus[0].memoryVerified, false);
  assert.equal(inferencePlanForHardware(profile, { contextWindow: 32768 }).options.num_ctx, 4096);
  assert.equal(profile.acceleration.verified, false);
  assert.deepEqual(parseWindowsAdapters('{bad'), []);
  assert.deepEqual(parseWindowsAdapters('{"Name":"Microsoft Basic Display Adapter"}'), []);
});

test('automatic CPU context and model budget scale with actual RAM and leave OS headroom', async () => {
  for (const [total, free, expected] of [
    [8, 5, 2048],
    [16, 10, 4096],
    [32, 20, 8192],
    [64, 40, 16384],
  ]) {
    const profile = await getHardwareProfile({
      run: noGpu,
      env: {},
      platform: 'linux',
      ...host,
      totalMemory: total * GiB,
      freeMemory: free * GiB,
      residency: [],
    });
    const plan = inferencePlanForHardware(profile, { contextWindow: 32768 });
    assert.equal(plan.options.num_ctx, expected);
    assert.equal(plan.options.num_batch, 128);
    assert.ok(plan.modelBudgetBytes < free * GiB);
    assert.equal(plan.options.num_gpu, undefined);
  }
});

test('a heavy model on a small GPU and observed CPU placement keep CPU-safe context', async () => {
  const profile = await getHardwareProfile({
    run: nvidia,
    env: {},
    platform: 'win32',
    ...host,
    residency: [],
  });
  assert.equal(
    inferencePlanForHardware(profile, { contextWindow: 32768, modelSizeBytes: 8 * GiB }).options
      .num_ctx,
    4096,
  );
  const cpu = await getHardwareProfile({
    run: nvidia,
    env: {},
    platform: 'win32',
    ...host,
    residency: [{ name: 'fixture', size: 3 * GiB, size_vram: 0 }],
  });
  const plan = inferencePlanForHardware(cpu, {
    contextWindow: 32768,
    modelSizeBytes: 3 * GiB,
    modelId: 'fixture',
  });
  assert.equal(plan.mode, 'cpu');
  assert.equal(plan.options.num_ctx, 4096);
});

test('Ollama residency distinguishes CPU, GPU, mixed and missing evidence accurately', () => {
  const model = { name: 'fixture', size: 4 * GiB };
  assert.deepEqual(accelerationForResidency([]), {
    mode: 'unknown',
    verified: false,
    source: 'unverified',
  });
  assert.equal(accelerationForResidency([{ ...model, size_vram: 0 }]).mode, 'cpu');
  assert.equal(accelerationForResidency([{ ...model, size_vram: 4 * GiB }]).mode, 'gpu');
  assert.equal(accelerationForResidency([{ ...model, size_vram: 2 * GiB }]).mode, 'mixed');
  assert.equal(accelerationForResidency([{ ...model, size_vram: null }]).verified, false);
  assert.equal(accelerationForResidency([{ ...model }]).verified, false);
});

test('actual GPU residency provides a budget when adapter VRAM cannot be probed', async () => {
  const profile = await getHardwareProfile({
    run: noGpu,
    env: {},
    platform: 'linux',
    ...host,
    totalMemory: 8 * GiB,
    freeMemory: 2 * GiB,
    residency: [
      { name: 'gpu-loaded:latest', size: 5 * GiB, size_vram: 5 * GiB, context_length: 4096 },
    ],
  });
  const plan = inferencePlanForHardware(profile, {
    modelId: 'gpu-loaded',
    modelSizeBytes: 4.5 * GiB,
    contextWindow: 8192,
  });
  assert.equal(profile.adapterDetected, false);
  assert.equal(plan.mode, 'gpu');
  assert.equal(plan.accelerationVerified, true);
  assert.equal(plan.gpuModelBudgetBytes, 5 * GiB);
  assert.equal(plan.modelFitsEstimate, true);
  assert.equal(plan.contextWindow, 4096);
});

test('GPU_PROFILE=off and manual context cap only reduce host limits, never force huge CPU context', async () => {
  let calls = 0;
  const run = async () => {
    calls++;
    return { status: 0, stdout: 'RTX 3050, 6144' };
  };
  const disabled = await getHardwareProfile({
    run,
    env: { GPU_PROFILE: 'off' },
    platform: 'win32',
    ...host,
    residency: [],
  });
  assert.equal(calls, 0);
  assert.equal(disabled.maxContext, 4096);
  const profile = await getHardwareProfile({
    run,
    env: { GPU_MAX_CONTEXT: '2048' },
    platform: 'linux',
    ...host,
    residency: [],
  });
  assert.equal(profile.maxContext, 2048);
  const larger = await getHardwareProfile({
    run: noGpu,
    env: { GPU_MAX_CONTEXT: '32768' },
    platform: 'linux',
    ...host,
    residency: [],
  });
  assert.equal(larger.maxContext, 4096);
});

test('CPU fallback has no GPU assumptions and required context cannot silently disappear', async () => {
  const profile = await getHardwareProfile({
    run: nvidia,
    env: {},
    platform: 'linux',
    ...host,
    residency: [],
  });
  const fallback = {
    ...profile,
    gpus: [],
    adapterDetected: false,
    detectionDisabled: true,
    acceleration: { mode: 'cpu', verified: true, source: 'runtime-fallback' },
    residency: [],
  };
  const plan = inferencePlanForHardware(fallback, {
    contextWindow: 8192,
    modelSizeBytes: 3 * GiB,
    requiredContext: 6000,
    modelId: 'fixture',
  });
  assert.equal(plan.options.num_ctx, 4096);
  assert.equal(plan.mode, 'cpu');
  assert.equal(plan.fitsRequiredContext, false);
});

test('resident model RAM can be reclaimed without treating weight disk size as VRAM', async () => {
  const profile = await getHardwareProfile({
    run: noGpu,
    env: {},
    platform: 'linux',
    ...host,
    freeMemory: 2 * GiB,
    residency: [{ name: 'loaded', size: 5 * GiB, size_vram: GiB }],
  });
  assert.ok(profile.memory.usableModelBytes > 4 * GiB);
  assert.equal(
    inferencePlanForHardware(profile, { modelSizeBytes: 100 * GiB }).modelFitsEstimate,
    false,
  );
});

test('cached compatibility snapshots never spawn a helper and residency updates do not probe', () => {
  const profile = getCachedHardwareProfile({
    ...host,
    adapters: [],
    residency: [],
    env: {},
    run: () => assert.fail('must not probe'),
  });
  assert.equal(profile.maxContext, 4096);
  assert.equal(getGpuProfile({ ...host, adapters: [], residency: [], env: {} }).detected, false);
  assert.equal(
    observeResidency([{ name: 'fixture', size: GiB, size_vram: 0 }]).acceleration.mode,
    'cpu',
  );
  observeResidency([]);
});

test('hardware discovery cancellation returns promptly without changing the default profile', async () => {
  const controller = new AbortController();
  const pending = getHardwareProfile({
    run: async () => new Promise((resolve) => setTimeout(() => resolve({ status: 1 }), 50)),
    env: {},
    platform: 'linux',
    signal: controller.signal,
    ...host,
  });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

// Real /api/show metadata: qwen3:8b (dense, 36 blocks) and qwen3.5:9b (hybrid, KV heads on every 4th block).
const qwen3 = {
  modelSizeBytes: Math.round(4.87 * GiB),
  ...modelArchitecture({
    'general.architecture': 'qwen3',
    'qwen3.block_count': 36,
    'qwen3.attention.head_count': 32,
    'qwen3.attention.head_count_kv': 8,
    'qwen3.attention.key_length': 128,
    'qwen3.attention.value_length': 128,
    'qwen3.embedding_length': 4096,
  }),
};
const qwen35 = {
  modelSizeBytes: Math.round(6.14 * GiB),
  ...modelArchitecture({
    'general.architecture': 'qwen35',
    'qwen35.block_count': 32,
    'qwen35.attention.head_count': 16,
    'qwen35.attention.head_count_kv': Array.from({ length: 32 }, (_, i) => (i % 4 === 3 ? 4 : 0)),
    'qwen35.attention.key_length': 256,
    'qwen35.attention.value_length': 256,
  }),
};
const planFor = (profile, model, extra = {}) =>
  inferencePlanForHardware(profile, {
    contextWindow: 8192,
    modelSizeBytes: model.modelSizeBytes,
    modelLayers: model.layers,
    kvBytesPerToken: model.kvBytesPerToken,
    ...extra,
  });
const smi = (line) => async (file) => ({
  status: file === 'nvidia-smi' ? 0 : 1,
  stdout: file === 'nvidia-smi' ? `${line}\n` : '',
});

test('model shape from Ollama metadata: layer count and f16 KV bytes per token', () => {
  assert.deepEqual({ layers: qwen3.layers, kv: qwen3.kvBytesPerToken }, { layers: 36, kv: 147456 });
  // Only the 8 attention blocks of the hybrid model carry a KV cache.
  assert.deepEqual(
    { layers: qwen35.layers, kv: qwen35.kvBytesPerToken },
    { layers: 32, kv: 32768 },
  );
  // Head size falls back to embedding_length / head_count when key_length is absent.
  assert.equal(
    modelArchitecture({
      'general.architecture': 'phi3',
      'phi3.block_count': 32,
      'phi3.attention.head_count': 24,
      'phi3.attention.head_count_kv': 8,
      'phi3.embedding_length': 3072,
    }).kvBytesPerToken,
    131072,
  );
  assert.deepEqual(modelArchitecture({}), { layers: null, kvBytesPerToken: null });
});

test('GPU present: a model that fits VRAM gets every layer on the GPU at the requested context', async () => {
  const profile = await getHardwareProfile({
    run: smi('NVIDIA GeForce RTX 4070, 12288'),
    env: {},
    platform: 'linux',
    ...host,
    residency: [],
  });
  const plan = planFor(profile, qwen3);
  assert.equal(plan.offload, 'gpu');
  assert.equal(plan.options.num_gpu, 37); // 36 blocks + output layer
  assert.equal(plan.options.num_ctx, 8192);
  assert.equal(plan.options.num_batch, 256);
  assert.match(
    describeOffload('qwen3:8b', plan),
    /^\[gpu\] qwen3:8b: gpu \(37\/37 layers on GPU, ctx 8192/,
  );
});

test('GPU present: context is capped so the whole model stays in a 6 GB card', async () => {
  const profile = await getHardwareProfile({
    run: smi('NVIDIA GeForce RTX 3050 6GB Laptop GPU, 6144'),
    env: {},
    platform: 'win32',
    ...host,
    totalMemory: 32 * GiB,
    freeMemory: 20 * GiB,
    residency: [],
  });
  const plan = planFor(profile, qwen3);
  assert.equal(plan.offload, 'gpu');
  assert.equal(plan.options.num_gpu, 37);
  assert.equal(plan.options.num_ctx, 4096);
  assert.ok(plan.vramEstimateBytes <= 6144 * 1024 ** 2 * 0.9);
  // A caller whose prompt is already sized for 8192 keeps it: layers are fitted around it instead.
  const kept = planFor(profile, qwen3, { gpuContextFloor: 8192 });
  assert.equal(kept.offload, 'partial');
  assert.equal(kept.options.num_ctx, 8192);
  assert.equal(kept.options.num_gpu, 33);
  // So does a request that needs more context than the GPU-fit cap.
  assert.equal(planFor(profile, qwen3, { requiredContext: 6000 }).options.num_ctx, 8192);
});

test('small VRAM: a model larger than the card is partly offloaded, never forced to CPU', async () => {
  const profile = await getHardwareProfile({
    run: smi('NVIDIA GeForce GTX 1650, 4096'),
    env: {},
    platform: 'win32',
    ...host,
    residency: [],
  });
  const plan = planFor(profile, qwen35);
  assert.equal(plan.offload, 'partial');
  assert.equal(plan.options.num_gpu, 18);
  assert.equal(plan.totalLayers, 33);
  assert.equal(plan.options.num_ctx, 4096);
  assert.ok(plan.vramEstimateBytes <= 4096 * 1024 ** 2 * 0.9);
  assert.match(describeOffload('qwen3.5:9b', plan), /partial \(18\/33 layers on GPU/);
});

test('no GPU: CPU plan with no forced num_gpu, and Ollama placement when VRAM is unverified', async () => {
  const profile = await getHardwareProfile({
    run: noGpu,
    env: {},
    platform: 'linux',
    ...host,
    residency: [],
  });
  const plan = planFor(profile, qwen3);
  assert.equal(plan.offload, 'cpu');
  assert.equal(plan.options.num_gpu, undefined);
  assert.equal(plan.options.num_ctx, 4096);
  assert.equal(plan.options.num_batch, 128);
  assert.match(describeOffload('qwen3:8b', plan), /cpu \(no usable GPU, CPU only, ctx 4096\)/);
  // GPU_PROFILE=off behaves the same even with a working NVIDIA card.
  const off = await getHardwareProfile({
    run: nvidia,
    env: { GPU_PROFILE: 'off' },
    platform: 'linux',
    ...host,
    residency: [],
  });
  assert.equal(planFor(off, qwen3).offload, 'cpu');
  assert.equal(planFor(off, qwen3).options.num_gpu, undefined);
  // AMD/Intel inventory without a memory probe: Ollama keeps its own automatic offload.
  const amd = await getHardwareProfile({
    run: async (file) =>
      file === 'nvidia-smi'
        ? { status: 1, stdout: '' }
        : { status: 0, stdout: '{"Name":"AMD Radeon RX 7800 XT","AdapterRAM":4294967295}' },
    env: {},
    platform: 'win32',
    ...host,
    residency: [],
  });
  assert.equal(planFor(amd, qwen3).offload, 'auto');
  assert.equal(planFor(amd, qwen3).options.num_gpu, undefined);
});

test('a model whose explicit GPU placement failed goes back to Ollama auto offload', async () => {
  const profile = await getHardwareProfile({
    run: nvidia,
    env: {},
    platform: 'linux',
    ...host,
    residency: [],
  });
  try {
    noteGpuOffloadFailure('qwen3:8b');
    const plan = planFor(profile, qwen3, { modelId: 'qwen3:8b' });
    assert.equal(plan.offload, 'auto');
    assert.equal(plan.options.num_gpu, undefined);
    assert.equal(planFor(profile, qwen3, { modelId: 'other:7b' }).offload, 'gpu');
  } finally {
    resetGpuOffloadFailures();
  }
});

test('verified GPU automatically re-enables GPU layer offload even after earlier CPU residency, and parses live GPU metrics', async () => {
  const cpuResident = await getHardwareProfile({
    run: smi('NVIDIA GeForce RTX 3050 6GB Laptop GPU, 6144'),
    env: {},
    platform: 'win32',
    ...host,
    residency: [{ name: 'qwen3:8b', size: qwen3.modelSizeBytes, size_vram: 0 }],
  });
  const plan = planFor(cpuResident, qwen3, { modelId: 'qwen3:8b' });
  assert.equal(plan.offload, 'gpu');
  assert.equal(plan.options.num_gpu, 37);

  assert.deepEqual(
    parseNvidiaSmiLive('42, 3072, 6144, 61, NVIDIA GeForce RTX 3050 6GB Laptop GPU\n'),
    {
      utilizationPercent: 42,
      memoryUsedMiB: 3072,
      memoryTotalMiB: 6144,
      temperatureC: 61,
      name: 'NVIDIA GeForce RTX 3050 6GB Laptop GPU',
    },
  );
  assert.equal(parseNvidiaSmiLive(''), null);
});

test('hybrid VRAM + RAM budget fits 14B (~9 GB) models on 6 GB VRAM + 24 GB RAM while rejecting 27B (~17 GB)', async () => {
  const profile = await getHardwareProfile({
    run: smi('NVIDIA GeForce RTX 3050 6GB Laptop GPU, 6144'),
    env: {},
    platform: 'win32',
    ...host,
    totalMemory: 24 * GiB,
    freeMemory: 12 * GiB,
    residency: [],
  });
  const fit14b = inferencePlanForHardware(profile, {
    contextWindow: 8192,
    modelSizeBytes: Math.round(9.0 * GiB),
  });
  const fit14bQ5 = inferencePlanForHardware(profile, {
    contextWindow: 8192,
    modelSizeBytes: Math.round(9.8 * GiB),
  });
  const reject27b = inferencePlanForHardware(profile, {
    contextWindow: 8192,
    modelSizeBytes: Math.round(17.0 * GiB),
  });
  assert.equal(fit14b.modelFitsEstimate, true);
  assert.equal(fit14bQ5.modelFitsEstimate, true);
  assert.equal(reject27b.modelFitsEstimate, false);

  // Under realistic Windows desktop load (~8.8 GiB free RAM + 6 GB VRAM), a 14B Q5_K_M (~9.8 GiB)
  // still fits via hybrid GPU + RAM offload because ~5.2 GiB of layers reside in VRAM.
  const desktopLoad = await getHardwareProfile({
    run: smi('NVIDIA GeForce RTX 3050 6GB Laptop GPU, 6144'),
    env: {},
    platform: 'win32',
    ...host,
    totalMemory: 24 * GiB,
    freeMemory: Math.round(8.8 * GiB),
    residency: [],
  });
  assert.equal(
    inferencePlanForHardware(desktopLoad, {
      contextWindow: 8192,
      modelSizeBytes: Math.round(9.8 * GiB),
    }).modelFitsEstimate,
    true,
  );
});

test('OLLAMA_KV_CACHE_TYPE=q8_0 reduces KV cache footprint so more layers fit on 6 GB GPU', async () => {
  const prevKv = process.env.OLLAMA_KV_CACHE_TYPE;
  const profile = await getHardwareProfile({
    run: smi('NVIDIA GeForce RTX 3050 6GB Laptop GPU, 6144'),
    env: {},
    platform: 'win32',
    ...host,
    totalMemory: 24 * GiB,
    freeMemory: 14 * GiB,
    residency: [],
  });
  const qwen3_14b = {
    modelSizeBytes: Math.round(9.0 * GiB),
    layers: 40,
    kvBytesPerToken: 163840,
  };
  try {
    delete process.env.OLLAMA_KV_CACHE_TYPE;
    const f16Plan = planFor(profile, qwen3_14b, { gpuContextFloor: 8192 });
    process.env.OLLAMA_KV_CACHE_TYPE = 'q8_0';
    const q8Plan = planFor(profile, qwen3_14b, { gpuContextFloor: 8192 });
    assert.ok(
      q8Plan.options.num_gpu > f16Plan.options.num_gpu,
      `expected q8_0 KV cache to fit more GPU layers (${q8Plan.options.num_gpu} vs ${f16Plan.options.num_gpu})`,
    );
  } finally {
    if (prevKv === undefined) delete process.env.OLLAMA_KV_CACHE_TYPE;
    else process.env.OLLAMA_KV_CACHE_TYPE = prevKv;
  }
});
