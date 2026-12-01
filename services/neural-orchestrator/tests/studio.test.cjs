const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const {
  briefSchema,
  creativeSchema,
  buildCreativePrompt,
  studioHandler,
} = require("../dist/studio");
const { apiHandler } = require("../dist/api-handler");
const auth = require("../dist/auth");
const { Firestore } = require("@google-cloud/firestore");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore } = require("firebase-admin/firestore");
const { getStorage } = require("firebase-admin/storage");
const { getFunctions } = require("firebase-admin/functions");
const OpenAI = require("openai").default;
const {
  productionJobCreateSchema,
  productionJobProgressSchema,
  productionJobCompleteSchema,
  handleProductionJobRequest,
} = require("../dist/production-jobs");
const {
  prepareProductionJob,
  markProductionJobRetriesExhausted,
  decideVideoAttempt,
  decidePaidArtifactAttempt,
  PRODUCTION_WORKER_TIMEOUT_SECONDS,
  VIDEO_START_LEASE_MS,
} = require("../dist/production-worker");

const brief = {
  prompt: "A coffee mug launch",
  kind: "video",
  platform: "TikTok / Reels",
  tone: "Calm & considered",
  duration: 15,
  look: "ember",
};

const productionProject = {
  brief: {
    platform: "TikTok / Reels",
    tone: "Calm & considered",
    duration: 15,
    look: "ember",
  },
  creative: {
    title: "Coffee mug launch",
    caption: "Meet the new coffee mug.",
    hashtags: ["#Handmade"],
    scenes: Array.from({ length: 5 }, (_, index) => ({
      label: `Scene ${index + 1}`,
      text: `Scene ${index + 1}`,
      narration: index === 0 ? "A closer look at the details." : "A short narration.",
      direction: "Show the product.",
    })),
    workflow: [
      { title: "Review", detail: "Check the creative.", requiresApproval: true },
      { title: "Render", detail: "Render the approved creative.", requiresApproval: false },
      { title: "Publish", detail: "Publish only after approval.", requiresApproval: true },
    ],
  },
};

function response() {
  return {
    code: 200,
    body: null,
    set() {
      return this;
    },
    status(code) {
      this.code = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
  };
}
test("brief rejects unbounded input, arbitrary identities and unsupported settings", () => {
  assert.equal(briefSchema.safeParse(brief).success, true);
  for (const patch of [
    { prompt: "x".repeat(4001) },
    { userId: "someone-else" },
    { duration: 1000 },
    { platform: "arbitrary" },
  ])
    assert.equal(briefSchema.safeParse({ ...brief, ...patch }).success, false);
  assert.match(buildCreativePrompt(brief), /Do not promise virality/);
  assert.match(buildCreativePrompt(brief), /requiresApproval=true/);
});
test("creative contract rejects empty or malformed provider results", () => {
  assert.equal(creativeSchema.safeParse({}).success, false);
  assert.equal(
    creativeSchema.safeParse({ title: "Claim", scenes: [] }).success,
    false,
  );
});
test("studio rejects anonymous creation before any provider call", async () => {
  const res = response();
  await studioHandler(
    {
      method: "POST",
      path: "/api/studio/create",
      body: brief,
      get() {
        return undefined;
      },
    },
    res,
  );
  assert.equal(res.code, 401);
});
test("studio rejects unsupported HTTP methods", async () => {
  const res = response();
  await studioHandler({ method: "GET" }, res);
  assert.equal(res.code, 405);
});
test("studio status reports configuration without authenticating or invoking a provider", async () => {
  const model = process.env.FLOW_STUDIO_MODEL;
  delete process.env.FLOW_STUDIO_MODEL;
  try {
    const res = response();
    await studioHandler({ method: "GET", path: "/api/studio/status" }, res);
    assert.equal(res.code, 200);
    assert.equal(res.body.configured, false);
    assert.equal(res.body.capabilities.publishing, false);
    assert.equal(res.body.capabilities.video, "local");
    assert.equal(JSON.stringify(res.body).includes("apiKey"), false);
  } finally {
    if (model !== undefined) process.env.FLOW_STUDIO_MODEL = model;
  }
});
test("selected API rejects anonymous product access", async () => {
  const res = response();
  await apiHandler(
    {
      method: "GET",
      path: "/api/products",
      query: {},
      get() {
        return undefined;
      },
    },
    res,
  );
  assert.equal(res.code, 401);
});
test("a verified user cannot read another user’s product by ID", async () => {
  const authStub = mock.method(auth, "verifiedUser", async () => "owner-a");
  const databaseStub = mock.method(Firestore.prototype, "collection", () => ({
    doc() {
      return { get: async () => ({ exists: true, get: () => "owner-b" }) };
    },
  }));
  try {
    const res = response();
    await apiHandler(
      {
        method: "GET",
        path: "/api/products/private-product",
        query: { userId: "owner-b" },
        body: {},
        get() {},
      },
      res,
    );
    assert.equal(res.code, 404);
  } finally {
    authStub.mock.restore();
    databaseStub.mock.restore();
  }
});
test("the selected API never reports a workflow as running without an executor", async () => {
  const authStub = mock.method(auth, "verifiedUser", async () => "owner-a");
  const databaseStub = mock.method(Firestore.prototype, "collection", () => ({
    doc() {
      return { get: async () => ({ exists: true, get: () => "owner-a" }) };
    },
  }));
  try {
    const res = response();
    await apiHandler(
      {
        method: "POST",
        path: "/api/workflows/execute",
        query: {},
        body: { workflowId: "workflow-1" },
        get() {},
      },
      res,
    );
    assert.equal(res.code, 501);
    assert.match(res.body.error, /remains a draft/);
  } finally {
    authStub.mock.restore();
    databaseStub.mock.restore();
  }
});

test("authenticated AI creation validates the provider response and releases its quota lease", async () => {
  // Provider and database doubles verify integration without spending money or calling a live service.
  const savedModel = process.env.FLOW_STUDIO_MODEL;
  const savedKey = process.env.FLOW_STUDIO_OPENAI_KEY;
  process.env.FLOW_STUDIO_MODEL = "test-model";
  process.env.FLOW_STUDIO_OPENAI_KEY = "unit-test-placeholder";
  const writes = [];
  let providerCalls = 0;
  const stubs = [];
  const creative = {
    title: "Coffee mug launch",
    hook: "A closer look at handmade details.",
    alternateHooks: ["Made for quiet mornings.", "One detail worth noticing."],
    caption: "Meet the new coffee mug. What detail would you choose?",
    hashtags: ["#Handmade"],
    scenes: Array.from({ length: 5 }, (_, index) => ({ label: `Scene ${index + 1}`, text: "Original scene text", narration: "A short narration.", direction: "Show the product." })),
    workflow: Array.from({ length: 6 }, (_, index) => ({ title: `Step ${index + 1}`, detail: "Review the creative.", requiresApproval: true })),
  };
  try {
    stubs.push(mock.method(getAuth(), "verifyIdToken", async (token, checkRevoked) => {
      assert.equal(token, "test-session");
      assert.equal(checkRevoked, true);
      return { uid: "verified-owner" };
    }));
    stubs.push(mock.method(getFirestore(), "collection", (name) => {
      assert.equal(name, "studio_usage");
      return { doc(id) {
        assert.match(id, /^verified-owner_/);
        return { set: async (value) => { writes.push(value); } };
      } };
    }));
    stubs.push(mock.method(getFirestore(), "runTransaction", async (run) => run({
      get: async () => ({ get: () => 0 }),
      set: (_reference, value) => writes.push(value),
    })));
    stubs.push(mock.method(OpenAI.prototype, "post", async (_path, options) => {
      providerCalls++;
      assert.equal(options.body.model, "test-model");
      return { choices: [{ message: { content: JSON.stringify(creative) } }] };
    }));
    const res = response();
    await studioHandler({ method: "POST", path: "/api/studio/create", body: brief, get: () => "Bearer test-session" }, res);
    assert.equal(res.code, 200);
    assert.equal(res.body.source, "ai");
    assert.equal(res.body.creative.scenes[0].text, creative.hook);
    assert.equal(providerCalls, 1);
    assert.equal(writes[0].count, 1);
    assert.equal(writes.at(-1).leaseUntil, 0);
  } finally {
    for (const stub of stubs.reverse()) stub.mock.restore();
    if (savedModel === undefined) delete process.env.FLOW_STUDIO_MODEL;
    else process.env.FLOW_STUDIO_MODEL = savedModel;
    if (savedKey === undefined) delete process.env.FLOW_STUDIO_OPENAI_KEY;
    else process.env.FLOW_STUDIO_OPENAI_KEY = savedKey;
  }
});


test("production job contracts reject client-owned identity and malformed progress", () => {
  const jobId = "11111111-1111-4111-8111-111111111111";
  assert.equal(productionJobCreateSchema.safeParse({ jobId, projectId: "project-1", production: { generateNarration: false, generateVisuals: false, generateFootage: false }, project: productionProject }).success, true);
  assert.equal(productionJobCreateSchema.safeParse({ jobId, projectId: "project-1", production: { generateNarration: false, generateVisuals: false, generateFootage: false }, project: productionProject, userId: "other" }).success, false);
  assert.equal(
    productionJobCreateSchema.safeParse({
      jobId,
      projectId: "project-1",
      production: { generateNarration: false, generateVisuals: true, generateFootage: true },
      project: productionProject,
    }).success,
    false,
  );
    assert.equal(productionJobProgressSchema.safeParse({ stage: "rendering", progress: 50 }).success, true);
  assert.equal(productionJobProgressSchema.safeParse({ stage: "published", progress: 101 }).success, false);
  assert.equal(productionJobCompleteSchema.safeParse({
    artifact: { kind: "local-bundle", fileName: "flow.zip", mediaType: "application/zip", sizeBytes: 1234 },
  }).success, true);
});

test("production jobs are idempotent, persisted and terminal states reject regression", async () => {
  const jobId = "11111111-1111-4111-8111-111111111111";
  const store = new Map();
  const stubs = [];
  try {
    stubs.push(mock.method(getFirestore(), "collection", (name) => {
      assert.equal(name, "studio_users");
      return {
        doc(userId) {
          assert.equal(userId, "verified-owner");
          return {
            collection(child) {
              assert.equal(child, "production_jobs");
              return {
                doc(id) {
                  return {
                    id,
                    async get() {
                      return {
                        exists: store.has(id),
                        data: () => store.get(id),
                      };
                    },
                  };
                },
              };
            },
          };
        },
      };
    }));
    stubs.push(mock.method(getFirestore(), "runTransaction", async (run) => run({
      async get(ref) {
        return {
          exists: store.has(ref.id),
          data: () => store.get(ref.id),
        };
      },
      set(ref, value, options) {
        const current = store.get(ref.id) || {};
        store.set(ref.id, options?.merge ? { ...current, ...value } : value);
      },
    })));
    let enqueueCalls = 0;
    stubs.push(mock.method(getFunctions(), "taskQueue", (name) => {
      assert.equal(name, "productionWorker");
      return {
        async enqueue(payload) {
          enqueueCalls++;
          assert.deepEqual(payload, { userId: "verified-owner", jobId });
        },
      };
    }));

    let res = response();
    await handleProductionJobRequest(
      { method: "POST", path: "/api/studio/jobs", body: { jobId, projectId: "project-1", production: { generateNarration: false, generateVisuals: false, generateFootage: false }, project: productionProject } },
      res,
      "verified-owner",
    );
    assert.equal(res.code, 201);
    assert.equal(res.body.job.status, "running");
    assert.equal(res.body.job.stage, "queued");
    assert.equal(enqueueCalls, 1);

    res = response();
    await handleProductionJobRequest(
      { method: "POST", path: "/api/studio/jobs", body: { jobId, projectId: "project-1", production: { generateNarration: false, generateVisuals: false, generateFootage: false }, project: productionProject } },
      res,
      "verified-owner",
    );
    assert.equal(res.code, 200);
    assert.equal(enqueueCalls, 1);

    res = response();
    await handleProductionJobRequest(
      { method: "POST", path: `/api/studio/jobs/${jobId}/progress`, body: { stage: "rendering", progress: 40 } },
      res,
      "verified-owner",
    );
    assert.equal(res.code, 200);
    assert.equal(res.body.job.progress, 40);

    res = response();
    await handleProductionJobRequest(
      {
        method: "POST",
        path: `/api/studio/jobs/${jobId}/complete`,
        body: { artifact: { kind: "local-bundle", fileName: "flow.zip", mediaType: "application/zip", sizeBytes: 1234 } },
      },
      res,
      "verified-owner",
    );
    assert.equal(res.code, 200);
    assert.equal(res.body.job.status, "completed");
    assert.equal(res.body.job.progress, 100);

    res = response();
    await handleProductionJobRequest(
      { method: "POST", path: `/api/studio/jobs/${jobId}/progress`, body: { stage: "packaging", progress: 90 } },
      res,
      "verified-owner",
    );
    assert.equal(res.code, 409);

    res = response();
    await handleProductionJobRequest(
      { method: "GET", path: `/api/studio/jobs/${jobId}`, body: {} },
      res,
      "verified-owner",
    );
    assert.equal(res.code, 200);
    assert.equal(res.body.job.artifact.fileName, "flow.zip");
  } finally {
    for (const stub of stubs.reverse()) stub.mock.restore();
  }
});


test("production worker prepares a real server manifest before local rendering", async () => {
  const jobId = "22222222-2222-4222-8222-222222222222";
  const store = new Map([[jobId, {
    userId: "verified-owner",
    projectId: "project-2",
    status: "running",
    stage: "queued",
    progress: 2,
    projectSnapshot: { ...productionProject, production: { generateNarration: false, generateVisuals: false, generateFootage: false } },
    createdAt: new Date("2026-10-04T19:00:00Z"),
    updatedAt: new Date("2026-10-04T19:00:00Z"),
  }]]);
  const stubs = [];
  try {
    stubs.push(mock.method(getFirestore(), "collection", (name) => {
      assert.equal(name, "studio_users");
      return {
        doc(userId) {
          assert.equal(userId, "verified-owner");
          return {
            collection(child) {
              assert.equal(child, "production_jobs");
              return {
                doc(id) {
                  return {
                    id,
                    async set(value, options) {
                      const current = store.get(id) || {};
                      store.set(id, options?.merge ? { ...current, ...value } : value);
                    },
                  };
                },
              };
            },
          };
        },
      };
    }));
    stubs.push(mock.method(getFirestore(), "runTransaction", async (run) => run({
      async get(ref) {
        return { exists: store.has(ref.id), data: () => store.get(ref.id) };
      },
      set(ref, value, options) {
        const current = store.get(ref.id) || {};
        store.set(ref.id, options?.merge ? { ...current, ...value } : value);
      },
    })));

    await prepareProductionJob({ userId: "verified-owner", jobId });
    const job = store.get(jobId);
    assert.equal(job.stage, "ready_for_render");
    assert.equal(job.progress, 15);
    assert.equal(job.manifest.version, 1);
    assert.equal(job.manifest.sceneCount, 5);
    assert.equal(job.manifest.platform, "TikTok / Reels");
    assert.equal(job.manifest.requiresApproval, true);
    assert.equal(job.manifest.nextCapability, "local_render");
    assert.match(job.manifest.narrationText, /closer look/);
    assert.match(job.manifest.captionText, /#Handmade/);

    await prepareProductionJob({ userId: "verified-owner", jobId });
    assert.equal(store.get(jobId).stage, "ready_for_render");
  } finally {
    for (const stub of stubs.reverse()) stub.mock.restore();
  }
});


test("queue failure is recorded and the same job id can retry without duplication", async () => {
  const jobId = "33333333-3333-4333-8333-333333333333";
  const store = new Map();
  const stubs = [];
  let enqueueCalls = 0;
  try {
    stubs.push(mock.method(getFirestore(), "collection", () => ({
      doc() {
        return {
          collection() {
            return {
              doc(id) {
                return {
                  id,
                  async set(value, options) {
                    const current = store.get(id) || {};
                    store.set(id, options?.merge ? { ...current, ...value } : value);
                  },
                };
              },
            };
          },
        };
      },
    })));
    stubs.push(mock.method(getFirestore(), "runTransaction", async (run) => run({
      async get(ref) {
        return { exists: store.has(ref.id), data: () => store.get(ref.id) };
      },
      set(ref, value, options) {
        const current = store.get(ref.id) || {};
        store.set(ref.id, options?.merge ? { ...current, ...value } : value);
      },
    })));
    stubs.push(mock.method(getFunctions(), "taskQueue", () => ({
      async enqueue() {
        enqueueCalls++;
        if (enqueueCalls === 1) throw new Error("queue unavailable");
      },
    })));

    let res = response();
    await handleProductionJobRequest(
      { method: "POST", path: "/api/studio/jobs", body: { jobId, projectId: "project-3", production: { generateNarration: false, generateVisuals: false, generateFootage: false }, project: productionProject } },
      res,
      "verified-owner",
    );
    assert.equal(res.code, 503);
    assert.equal(store.get(jobId).status, "failed");
    assert.equal(store.get(jobId).failure.code, "queue_unavailable");

    res = response();
    await handleProductionJobRequest(
      { method: "POST", path: "/api/studio/jobs", body: { jobId, projectId: "project-3", production: { generateNarration: false, generateVisuals: false, generateFootage: false }, project: productionProject } },
      res,
      "verified-owner",
    );
    assert.equal(res.code, 201);
    assert.equal(enqueueCalls, 2);
    assert.equal(store.get(jobId).status, "running");
    assert.equal(store.get(jobId).stage, "queued");
    assert.equal(store.get(jobId).failure, null);
  } finally {
    for (const stub of stubs.reverse()) stub.mock.restore();
  }
});

test("production worker records invalid server snapshot as non-retryable preparation failure", async () => {
  const jobId = "44444444-4444-4444-8444-444444444444";
  const store = new Map([[jobId, {
    userId: "verified-owner",
    projectId: "project-4",
    status: "running",
    stage: "queued",
    progress: 2,
    projectSnapshot: { broken: true },
  }]]);
  const stubs = [];
  try {
    stubs.push(mock.method(getFirestore(), "collection", () => ({
      doc() {
        return {
          collection() {
            return {
              doc(id) {
                return {
                  id,
                  async set(value, options) {
                    const current = store.get(id) || {};
                    store.set(id, options?.merge ? { ...current, ...value } : value);
                  },
                };
              },
            };
          },
        };
      },
    })));
    stubs.push(mock.method(getFirestore(), "runTransaction", async (run) => run({
      async get(ref) {
        return { exists: store.has(ref.id), data: () => store.get(ref.id) };
      },
      set(ref, value, options) {
        const current = store.get(ref.id) || {};
        store.set(ref.id, options?.merge ? { ...current, ...value } : value);
      },
    })));

    await prepareProductionJob({ userId: "verified-owner", jobId });
    const failed = store.get(jobId);
    assert.equal(failed.status, "failed");
    assert.equal(failed.stage, "failed");
    assert.equal(failed.failure.code, "server_prepare_failed");
    assert.equal(failed.failure.retryable, false);
  } finally {
    for (const stub of stubs.reverse()) stub.mock.restore();
  }
});


test("production worker generates AI narration once, stores it privately, and records provenance", async () => {
  const jobId = "55555555-5555-4555-8555-555555555555";
  const savedEnv = {
    key: process.env.FLOW_STUDIO_OPENAI_KEY,
    model: process.env.FLOW_STUDIO_TTS_MODEL,
    voice: process.env.FLOW_STUDIO_TTS_VOICE,
    bucket: process.env.FLOW_STUDIO_MEDIA_BUCKET,
  };
  process.env.FLOW_STUDIO_OPENAI_KEY = "unit-test-placeholder";
  process.env.FLOW_STUDIO_TTS_MODEL = "test-tts-model";
  process.env.FLOW_STUDIO_TTS_VOICE = "test-voice";
  process.env.FLOW_STUDIO_MEDIA_BUCKET = "private-test-bucket";

  const store = new Map();
  const quota = new Map();
  store.set(jobId, {
    userId: "verified-owner",
    projectId: "project-5",
    status: "running",
    stage: "queued",
    progress: 2,
    projectSnapshot: { ...productionProject, production: { generateNarration: true, generateVisuals: false, generateFootage: false } },
  });
  let media = null;
  let providerCalls = 0;
  const file = {
    async exists() { return [Boolean(media)]; },
    async save(bytes) { media = Buffer.from(bytes); },
    async getMetadata() { return [{ size: String(media?.length || 0) }]; },
    async download() { return [media]; },
  };
  const stubs = [];
  try {
    stubs.push(mock.method(getFirestore(), "collection", (name) => {
      if (name === "studio_users") return {
        doc() {
          return {
            collection(child) {
              assert.equal(child, "production_jobs");
              return { doc(id) {
                return {
                  id,
                  kind: "job",
                  async get() {
                    const value = store.get(id);
                    return {
                      exists: Boolean(value),
                      data: () => value,
                      get: (key) => value?.[key],
                    };
                  },
                  async set(value, options) {
                    const current = store.get(id) || {};
                    store.set(id, options?.merge ? { ...current, ...value } : value);
                  },
                };
              } };
            },
          };
        },
      };
      if (name === "studio_tts_usage") return {
        doc(id) { return { id, kind: "quota" }; },
      };
      throw new Error(`Unexpected collection ${name}`);
    }));
    stubs.push(mock.method(getFirestore(), "runTransaction", async (run) => run({
      async get(ref) {
        const source = ref.kind === "quota" ? quota : store;
        const value = source.get(ref.id);
        return {
          exists: Boolean(value),
          data: () => value,
          get: (key) => value?.[key],
        };
      },
      set(ref, value, options) {
        const source = ref.kind === "quota" ? quota : store;
        const current = source.get(ref.id) || {};
        source.set(ref.id, options?.merge ? { ...current, ...value } : value);
      },
    })));
    stubs.push(mock.method(getStorage(), "bucket", (name) => {
      assert.equal(name, "private-test-bucket");
      return { file: (objectName) => {
        assert.match(objectName, /studio-users\/verified-owner\/jobs\/55555555/);
        return file;
      } };
    }));
    stubs.push(mock.method(OpenAI.prototype, "post", async (path, options) => {
      assert.equal(path, "/audio/speech");
      assert.equal(options.body.model, "test-tts-model");
      assert.equal(options.body.voice, "test-voice");
      assert.match(options.body.input, /closer look/i);
      providerCalls++;
      return { arrayBuffer: async () => Buffer.from("fake-mp3-bytes") };
    }));

    await prepareProductionJob({ userId: "verified-owner", jobId });
    const result = store.get(jobId);
    assert.equal(result.stage, "ready_for_render");
    assert.equal(result.narration.kind, "ai");
    assert.equal(result.narration.provider, "openai");
    assert.equal(result.narration.model, "test-tts-model");
    assert.equal(result.narration.voice, "test-voice");
    assert.equal(result.narration.disclosureRequired, true);
    assert.equal(providerCalls, 1);
    assert.equal(quota.values().next().value.count, 1);
    assert.ok(media.length > 0);

    await prepareProductionJob({ userId: "verified-owner", jobId });
    assert.equal(providerCalls, 1);
  } finally {
    for (const stub of stubs.reverse()) stub.mock.restore();
    for (const [key, value] of Object.entries({
      FLOW_STUDIO_OPENAI_KEY: savedEnv.key,
      FLOW_STUDIO_TTS_MODEL: savedEnv.model,
      FLOW_STUDIO_TTS_VOICE: savedEnv.voice,
      FLOW_STUDIO_MEDIA_BUCKET: savedEnv.bucket,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("production worker does not reissue TTS after an ambiguous paid request", async () => {
  const jobId = "56565656-5656-4565-8565-565656565656";
  const savedEnv = {
    key: process.env.FLOW_STUDIO_OPENAI_KEY,
    model: process.env.FLOW_STUDIO_TTS_MODEL,
    voice: process.env.FLOW_STUDIO_TTS_VOICE,
    bucket: process.env.FLOW_STUDIO_MEDIA_BUCKET,
  };
  process.env.FLOW_STUDIO_OPENAI_KEY = "unit-test-placeholder";
  process.env.FLOW_STUDIO_TTS_MODEL = "test-tts-model";
  process.env.FLOW_STUDIO_TTS_VOICE = "test-voice";
  process.env.FLOW_STUDIO_MEDIA_BUCKET = "private-test-bucket";

  const store = new Map([[jobId, {
    userId: "verified-owner",
    projectId: "project-tts-ambiguous",
    status: "running",
    stage: "queued",
    progress: 2,
    projectSnapshot: {
      ...productionProject,
      production: { generateNarration: true, generateVisuals: false, generateFootage: false },
    },
  }]]);
  const quota = new Map();
  let media = null;
  let providerCalls = 0;
  const file = {
    async exists() { return [Boolean(media)]; },
    async save(bytes) { media = Buffer.from(bytes); },
    async getMetadata() { return [{ size: String(media?.length || 0) }]; },
  };
  const stubs = [];
  try {
    stubs.push(mock.method(getFirestore(), "collection", (name) => {
      if (name === "studio_users") return {
        doc(userId) {
          assert.equal(userId, "verified-owner");
          return {
            collection(child) {
              assert.equal(child, "production_jobs");
              return { doc(id) {
                return {
                  id,
                  kind: "job",
                  async set(value, options) {
                    const current = store.get(id) || {};
                    store.set(id, options?.merge ? { ...current, ...value } : value);
                  },
                };
              } };
            },
          };
        },
      };
      if (name === "studio_tts_usage") return {
        doc(id) { return { id, kind: "quota" }; },
      };
      throw new Error(`Unexpected collection ${name}`);
    }));
    stubs.push(mock.method(getFirestore(), "runTransaction", async (run) => run({
      async get(ref) {
        const source = ref.kind === "quota" ? quota : store;
        const value = source.get(ref.id);
        return {
          exists: Boolean(value),
          data: () => value,
          get: (key) => value?.[key],
        };
      },
      set(ref, value, options) {
        const source = ref.kind === "quota" ? quota : store;
        const current = source.get(ref.id) || {};
        source.set(ref.id, options?.merge ? { ...current, ...value } : value);
      },
    })));
    stubs.push(mock.method(getStorage(), "bucket", (name) => {
      assert.equal(name, "private-test-bucket");
      return { file: (objectName) => {
        assert.match(objectName, /studio-users\/verified-owner\/jobs\/56565656/);
        return file;
      } };
    }));
    stubs.push(mock.method(OpenAI.prototype, "post", async (path) => {
      assert.equal(path, "/audio/speech");
      providerCalls++;
      throw new Error("simulated timeout after provider acceptance");
    }));

    await assert.rejects(
      prepareProductionJob({ userId: "verified-owner", jobId }),
      /simulated timeout after provider acceptance/,
    );
    assert.equal(store.get(jobId).narrationAttemptCharged, true);
    assert.equal(quota.values().next().value.count, 1);

    await prepareProductionJob({ userId: "verified-owner", jobId });
    assert.equal(providerCalls, 1);
    assert.equal(store.get(jobId).status, "failed");
    assert.deepEqual(store.get(jobId).failure, {
      code: "narration_start_outcome_unknown",
      retryable: false,
    });
    assert.equal(media, null);
  } finally {
    for (const stub of stubs.reverse()) stub.mock.restore();
    for (const [key, value] of Object.entries({
      FLOW_STUDIO_OPENAI_KEY: savedEnv.key,
      FLOW_STUDIO_TTS_MODEL: savedEnv.model,
      FLOW_STUDIO_TTS_VOICE: savedEnv.voice,
      FLOW_STUDIO_MEDIA_BUCKET: savedEnv.bucket,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("generated narration is served only through the authenticated job path", async () => {
  const jobId = "66666666-6666-4666-8666-666666666666";
  const bytes = Buffer.from("private-audio");
  const stubs = [];
  try {
    stubs.push(mock.method(getFirestore(), "collection", () => ({
      doc(userId) {
        assert.equal(userId, "verified-owner");
        return {
          collection() {
            return { doc(id) {
              assert.equal(id, jobId);
              return {
                async get() {
                  return {
                    exists: true,
                    get(key) {
                      if (key !== "narration") return undefined;
                      return {
                        bucket: "private-test-bucket",
                        object: `studio-users/verified-owner/jobs/${jobId}/narration.mp3`,
                        mediaType: "audio/mpeg",
                      };
                    },
                  };
                },
              };
            } };
          },
        };
      },
    })));
    stubs.push(mock.method(getStorage(), "bucket", () => ({
      file() { return { download: async () => [bytes] }; },
    })));
    const res = response();
    await handleProductionJobRequest(
      { method: "GET", path: `/api/studio/jobs/${jobId}/narration`, body: {} },
      res,
      "verified-owner",
    );
    assert.equal(res.code, 200);
    assert.deepEqual(res.body, bytes);
  } finally {
    for (const stub of stubs.reverse()) stub.mock.restore();
  }
});


test("exhausted task retries move a running production job to an honest terminal failure", async () => {
  const jobId = "77777777-7777-4777-8777-777777777777";
  const ambiguousJobId = "88888888-8888-4888-8888-888888888888";
  const store = new Map([
    [jobId, { status: "running", stage: "generating_narration", progress: 10 }],
    [ambiguousJobId, {
      status: "running",
      stage: "generating_video",
      progress: 10,
      videoAttemptCharged: true,
      videoStartState: "dispatching",
    }],
  ]);
  const stubs = [];
  try {
    stubs.push(mock.method(getFirestore(), "collection", () => ({
      doc() {
        return {
          collection() {
            return { doc(id) { return { id }; } };
          },
        };
      },
    })));
    stubs.push(mock.method(getFirestore(), "runTransaction", async (run) => run({
      async get(ref) {
        const value = store.get(ref.id);
        return { exists: Boolean(value), data: () => value };
      },
      set(ref, value, options) {
        const current = store.get(ref.id) || {};
        store.set(ref.id, options?.merge ? { ...current, ...value } : value);
      },
    })));

    await markProductionJobRetriesExhausted({ userId: "verified-owner", jobId });
    await markProductionJobRetriesExhausted({ userId: "verified-owner", jobId: ambiguousJobId });
    const failed = store.get(jobId);
    assert.equal(failed.status, "failed");
    assert.equal(failed.stage, "failed");
    assert.equal(failed.failure.code, "worker_retries_exhausted");
    assert.equal(failed.failure.retryable, true);
    const ambiguous = store.get(ambiguousJobId);
    assert.equal(ambiguous.status, "failed");
    assert.equal(ambiguous.failure.code, "video_start_outcome_unknown");
    assert.equal(ambiguous.failure.retryable, false);
    assert.equal(ambiguous.videoStartState, "unknown");
  } finally {
    for (const stub of stubs.reverse()) stub.mock.restore();
  }
});


test("production worker generates one private visual per scene and reuses them on replay", async () => {
  const jobId = "88888888-8888-4888-8888-888888888888";
  const savedEnv = {
    key: process.env.FLOW_STUDIO_OPENAI_KEY,
    model: process.env.FLOW_STUDIO_IMAGE_MODEL,
    quality: process.env.FLOW_STUDIO_IMAGE_QUALITY,
    bucket: process.env.FLOW_STUDIO_MEDIA_BUCKET,
  };
  process.env.FLOW_STUDIO_OPENAI_KEY = "unit-test-placeholder";
  process.env.FLOW_STUDIO_IMAGE_MODEL = "test-image-model";
  process.env.FLOW_STUDIO_IMAGE_QUALITY = "medium";
  process.env.FLOW_STUDIO_MEDIA_BUCKET = "private-test-bucket";

  const store = new Map([[jobId, {
    userId: "verified-owner",
    projectId: "project-visuals",
    status: "running",
    stage: "queued",
    progress: 2,
    projectSnapshot: {
      ...productionProject,
      production: { generateNarration: false, generateVisuals: true, generateFootage: false },
    },
  }]]);
  const quota = new Map();
  const media = new Map();
  let providerCalls = 0;
  const stubs = [];
  try {
    stubs.push(mock.method(getFirestore(), "collection", (name) => {
      if (name === "studio_users") return {
        doc(userId) {
          assert.equal(userId, "verified-owner");
          return {
            collection(child) {
              assert.equal(child, "production_jobs");
              return { doc(id) {
                return {
                  id,
                  kind: "job",
                  async get() {
                    const value = store.get(id);
                    return {
                      exists: Boolean(value),
                      data: () => value,
                      get: (key) => value?.[key],
                    };
                  },
                  async set(value, options) {
                    const current = store.get(id) || {};
                    store.set(id, options?.merge ? { ...current, ...value } : value);
                  },
                };
              } };
            },
          };
        },
      };
      if (name === "studio_image_usage")
        return { doc(id) { return { id, kind: "quota" }; } };
      throw new Error(`Unexpected collection ${name}`);
    }));
    stubs.push(mock.method(getFirestore(), "runTransaction", async (run) => run({
      async get(ref) {
        const source = ref.kind === "quota" ? quota : store;
        const value = source.get(ref.id);
        return {
          exists: Boolean(value),
          data: () => value,
          get: (key) => value?.[key],
        };
      },
      set(ref, value, options) {
        const source = ref.kind === "quota" ? quota : store;
        const current = source.get(ref.id) || {};
        source.set(ref.id, options?.merge ? { ...current, ...value } : value);
      },
    })));
    stubs.push(mock.method(getStorage(), "bucket", (name) => {
      assert.equal(name, "private-test-bucket");
      return {
        file(objectName) {
          return {
            async exists() { return [media.has(objectName)]; },
            async save(bytes) { media.set(objectName, Buffer.from(bytes)); },
            async getMetadata() {
              return [{ size: String(media.get(objectName)?.length || 0) }];
            },
            async download() { return [media.get(objectName)]; },
          };
        },
      };
    }));
    stubs.push(mock.method(OpenAI.prototype, "post", async (path, options) => {
      assert.equal(path, "/images/generations");
      assert.equal(options.body.model, "test-image-model");
      assert.equal(options.body.size, "1024x1536");
      assert.equal(options.body.quality, "medium");
      assert.equal(options.body.output_format, "webp");
      assert.match(options.body.prompt, /portrait background image/i);
      providerCalls++;
      return {
        data: [{
          b64_json: Buffer.from(`scene-image-${providerCalls}`).toString("base64"),
        }],
      };
    }));

    await prepareProductionJob({ userId: "verified-owner", jobId });
    const result = store.get(jobId);
    assert.equal(result.stage, "ready_for_render");
    assert.equal(result.visuals.length, productionProject.creative.scenes.length);
    assert.equal(result.visuals[0].provider, "openai");
    assert.equal(result.visuals[0].model, "test-image-model");
    assert.equal(result.visuals[0].quality, "medium");
    assert.equal(result.visuals[0].mediaType, "image/webp");
    assert.equal(providerCalls, productionProject.creative.scenes.length);
    assert.equal(quota.values().next().value.count, productionProject.creative.scenes.length);
    assert.equal(media.size, productionProject.creative.scenes.length);

    await prepareProductionJob({ userId: "verified-owner", jobId });
    assert.equal(providerCalls, productionProject.creative.scenes.length);

    const res = response();
    await handleProductionJobRequest(
      { method: "GET", path: `/api/studio/jobs/${jobId}`, body: {} },
      res,
      "verified-owner",
    );
    assert.equal(res.code, 200);
    assert.equal(res.body.job.visuals.length, productionProject.creative.scenes.length);
    assert.equal(res.body.job.visuals[0].bucket, undefined);
    assert.equal(res.body.job.visuals[0].object, undefined);
  } finally {
    for (const stub of stubs.reverse()) stub.mock.restore();
    for (const [key, value] of Object.entries({
      FLOW_STUDIO_OPENAI_KEY: savedEnv.key,
      FLOW_STUDIO_IMAGE_MODEL: savedEnv.model,
      FLOW_STUDIO_IMAGE_QUALITY: savedEnv.quality,
      FLOW_STUDIO_MEDIA_BUCKET: savedEnv.bucket,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("production worker fails closed when a charged visual attempt has missing scene artifacts", async () => {
  const jobId = "89898989-8989-4989-8989-898989898989";
  const savedEnv = {
    key: process.env.FLOW_STUDIO_OPENAI_KEY,
    model: process.env.FLOW_STUDIO_IMAGE_MODEL,
    quality: process.env.FLOW_STUDIO_IMAGE_QUALITY,
    bucket: process.env.FLOW_STUDIO_MEDIA_BUCKET,
  };
  process.env.FLOW_STUDIO_OPENAI_KEY = "unit-test-placeholder";
  process.env.FLOW_STUDIO_IMAGE_MODEL = "test-image-model";
  process.env.FLOW_STUDIO_IMAGE_QUALITY = "medium";
  process.env.FLOW_STUDIO_MEDIA_BUCKET = "private-test-bucket";

  const store = new Map([[jobId, {
    userId: "verified-owner",
    projectId: "project-visual-ambiguous",
    status: "running",
    stage: "generating_visuals",
    progress: 10,
    visualAttemptCharged: true,
    projectSnapshot: {
      ...productionProject,
      production: { generateNarration: false, generateVisuals: true, generateFootage: false },
    },
  }]]);
  const quota = new Map();
  const media = new Map([
    [`studio-users/verified-owner/jobs/${jobId}/scene-00.webp`, Buffer.from("first-scene")],
  ]);
  let providerCalls = 0;
  const stubs = [];
  try {
    stubs.push(mock.method(getFirestore(), "collection", (name) => {
      if (name === "studio_users") return {
        doc(userId) {
          assert.equal(userId, "verified-owner");
          return {
            collection(child) {
              assert.equal(child, "production_jobs");
              return { doc(id) {
                return {
                  id,
                  kind: "job",
                  async set(value, options) {
                    const current = store.get(id) || {};
                    store.set(id, options?.merge ? { ...current, ...value } : value);
                  },
                };
              } };
            },
          };
        },
      };
      if (name === "studio_image_usage") return {
        doc(id) { return { id, kind: "quota" }; },
      };
      throw new Error(`Unexpected collection ${name}`);
    }));
    stubs.push(mock.method(getFirestore(), "runTransaction", async (run) => run({
      async get(ref) {
        const source = ref.kind === "quota" ? quota : store;
        const value = source.get(ref.id);
        return {
          exists: Boolean(value),
          data: () => value,
          get: (key) => value?.[key],
        };
      },
      set(ref, value, options) {
        const source = ref.kind === "quota" ? quota : store;
        const current = source.get(ref.id) || {};
        source.set(ref.id, options?.merge ? { ...current, ...value } : value);
      },
    })));
    stubs.push(mock.method(getStorage(), "bucket", (name) => {
      assert.equal(name, "private-test-bucket");
      return {
        file(objectName) {
          return {
            async exists() { return [media.has(objectName)]; },
          };
        },
      };
    }));
    stubs.push(mock.method(OpenAI.prototype, "post", async () => {
      providerCalls++;
      throw new Error("provider must not be called for an ambiguous replay");
    }));

    await prepareProductionJob({ userId: "verified-owner", jobId });
    assert.equal(providerCalls, 0);
    assert.equal(store.get(jobId).status, "failed");
    assert.deepEqual(store.get(jobId).failure, {
      code: "visual_start_outcome_unknown",
      retryable: false,
    });
    assert.equal(quota.size, 0);
  } finally {
    for (const stub of stubs.reverse()) stub.mock.restore();
    for (const [key, value] of Object.entries({
      FLOW_STUDIO_OPENAI_KEY: savedEnv.key,
      FLOW_STUDIO_IMAGE_MODEL: savedEnv.model,
      FLOW_STUDIO_IMAGE_QUALITY: savedEnv.quality,
      FLOW_STUDIO_MEDIA_BUCKET: savedEnv.bucket,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("generated scene visuals are served only through the authenticated job path", async () => {
  const jobId = "99999999-9999-4999-8999-999999999999";
  const bytes = Buffer.from("private-scene-image");
  const stubs = [];
  try {
    stubs.push(mock.method(getFirestore(), "collection", () => ({
      doc(userId) {
        assert.equal(userId, "verified-owner");
        return {
          collection() {
            return { doc(id) {
              assert.equal(id, jobId);
              return {
                async get() {
                  return {
                    exists: true,
                    get(key) {
                      if (key !== "visuals") return undefined;
                      return [{
                        bucket: "private-test-bucket",
                        object: `studio-users/verified-owner/jobs/${jobId}/scene-00.webp`,
                        mediaType: "image/webp",
                      }];
                    },
                  };
                },
              };
            } };
          },
        };
      },
    })));
    stubs.push(mock.method(getStorage(), "bucket", (name) => {
      assert.equal(name, "private-test-bucket");
      return {
        file(objectName) {
          assert.match(objectName, /scene-00\.webp$/);
          return { download: async () => [bytes] };
        },
      };
    }));

    const res = response();
    await handleProductionJobRequest(
      { method: "GET", path: `/api/studio/jobs/${jobId}/visuals/0`, body: {} },
      res,
      "verified-owner",
    );
    assert.equal(res.code, 200);
    assert.deepEqual(res.body, bytes);
  } finally {
    for (const stub of stubs.reverse()) stub.mock.restore();
  }
});


test("paid media replay decisions reuse durable artifacts and fail closed without them", () => {
  assert.equal(decidePaidArtifactAttempt(false, false), "start");
  assert.equal(decidePaidArtifactAttempt(true, false), "unknown");
  assert.equal(decidePaidArtifactAttempt(false, true), "reuse");
  assert.equal(decidePaidArtifactAttempt(true, true), "reuse");
});

test("Veo attempt decisions never resubmit an ambiguous paid provider start", () => {
  const now = Date.now();
  assert.equal(PRODUCTION_WORKER_TIMEOUT_SECONDS, 1800);
  assert.equal(VIDEO_START_LEASE_MS, (PRODUCTION_WORKER_TIMEOUT_SECONDS + 60) * 1000);
  assert.ok(VIDEO_START_LEASE_MS > PRODUCTION_WORKER_TIMEOUT_SECONDS * 1000);
  const operationName =
    "projects/flow-test-project/locations/us-central1/publishers/google/models/veo-3.1-fast-generate-001/operations/op-1";
  assert.deepEqual(decideVideoAttempt({}, now), { kind: "charge" });
  assert.deepEqual(
    decideVideoAttempt({
      videoAttemptCharged: true,
      videoStartState: "dispatching",
      videoStartLeaseUntil: new Date(now + 60_000),
    }, now),
    { kind: "in_progress" },
  );
  assert.deepEqual(
    decideVideoAttempt({
      videoAttemptCharged: true,
      videoStartState: "dispatching",
      videoStartLeaseUntil: { toMillis: () => now + 60_000 },
    }, now),
    { kind: "in_progress" },
  );
  assert.deepEqual(
    decideVideoAttempt({
      videoAttemptCharged: true,
      videoStartState: "dispatching",
      videoStartLeaseUntil: new Date(now + VIDEO_START_LEASE_MS),
    }, now),
    { kind: "in_progress" },
  );
  assert.deepEqual(
    decideVideoAttempt({
      videoAttemptCharged: true,
      videoStartState: "dispatching",
      videoStartLeaseUntil: new Date(now - 1),
    }, now),
    { kind: "unknown" },
  );
  assert.deepEqual(decideVideoAttempt({ videoAttemptCharged: true }, now), { kind: "unknown" });
  assert.deepEqual(
    decideVideoAttempt({ videoAttemptCharged: true, videoOperationName: operationName }, now),
    { kind: "resume", operationName },
  );
});

test("Veo auth failure retries before quota reservation, then starts once and records private footage", async () => {
  const jobId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const savedEnv = {
    project: process.env.GOOGLE_CLOUD_PROJECT,
    location: process.env.FLOW_STUDIO_VERTEX_LOCATION,
    model: process.env.FLOW_STUDIO_VIDEO_MODEL,
    duration: process.env.FLOW_STUDIO_VIDEO_DURATION,
    resolution: process.env.FLOW_STUDIO_VIDEO_RESOLUTION,
    bucket: process.env.FLOW_STUDIO_MEDIA_BUCKET,
    poll: process.env.FLOW_STUDIO_VIDEO_POLL_MS,
  };
  process.env.GOOGLE_CLOUD_PROJECT = "flow-test-project";
  process.env.FLOW_STUDIO_VERTEX_LOCATION = "us-central1";
  process.env.FLOW_STUDIO_VIDEO_MODEL = "veo-3.1-fast-generate-001";
  process.env.FLOW_STUDIO_VIDEO_DURATION = "4";
  process.env.FLOW_STUDIO_VIDEO_RESOLUTION = "720p";
  process.env.FLOW_STUDIO_MEDIA_BUCKET = "private-test-bucket";
  process.env.FLOW_STUDIO_VIDEO_POLL_MS = "0";

  const store = new Map([[jobId, {
    userId: "verified-owner",
    projectId: "project-video",
    status: "running",
    stage: "queued",
    progress: 2,
    projectSnapshot: {
      ...productionProject,
      production: {
        generateNarration: false,
        generateVisuals: false,
        generateFootage: true,
      },
    },
  }]]);
  const quota = new Map();
  let tokenCalls = 0;
  let startCalls = 0;
  let pollCalls = 0;
  const mp4 = Buffer.from("fake-veo-mp4");
  const videoObject = {
    name: `studio-users/verified-owner/jobs/${jobId}/veo/generated-0.mp4`,
    async getMetadata() { return [{ size: String(mp4.length) }]; },
    async download() { return [mp4]; },
  };
  const stubs = [];
  try {
    stubs.push(mock.method(getFirestore(), "collection", (name) => {
      if (name === "studio_users") return {
        doc(userId) {
          assert.equal(userId, "verified-owner");
          return {
            collection(child) {
              assert.equal(child, "production_jobs");
              return { doc(id) {
                return {
                  id,
                  kind: "job",
                  async get() {
                    const value = store.get(id);
                    return {
                      exists: Boolean(value),
                      data: () => value,
                      get: (key) => value?.[key],
                    };
                  },
                  async set(value, options) {
                    const current = store.get(id) || {};
                    store.set(id, options?.merge ? { ...current, ...value } : value);
                  },
                };
              } };
            },
          };
        },
      };
      if (name === "studio_video_usage")
        return { doc(id) { return { id, kind: "quota" }; } };
      throw new Error(`Unexpected collection ${name}`);
    }));
    stubs.push(mock.method(getFirestore(), "runTransaction", async (run) => run({
      async get(ref) {
        const source = ref.kind === "quota" ? quota : store;
        const value = source.get(ref.id);
        return {
          exists: Boolean(value),
          data: () => value,
          get: (key) => value?.[key],
        };
      },
      set(ref, value, options) {
        const source = ref.kind === "quota" ? quota : store;
        const current = source.get(ref.id) || {};
        source.set(ref.id, options?.merge ? { ...current, ...value } : value);
      },
    })));
    stubs.push(mock.method(getStorage(), "bucket", (name) => {
      assert.equal(name, "private-test-bucket");
      return {
        async getFiles({ prefix }) {
          assert.equal(prefix, `studio-users/verified-owner/jobs/${jobId}/veo/`);
          return [[videoObject]];
        },
        file(objectName) {
          assert.equal(objectName, videoObject.name);
          return videoObject;
        },
      };
    }));
    stubs.push(mock.method(global, "fetch", async (url, options = {}) => {
      const target = String(url);
      if (target.startsWith("http://metadata.google.internal/")) {
        assert.equal(options.headers["Metadata-Flavor"], "Google");
        tokenCalls++;
        if (tokenCalls === 1) {
          return new Response(JSON.stringify({ error: "temporarily unavailable" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ access_token: "adc-token" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      assert.equal(options.headers.Authorization, "Bearer adc-token");
      if (target.endsWith(":predictLongRunning")) {
        startCalls++;
        const body = JSON.parse(options.body);
        assert.match(body.instances[0].prompt, /portrait motion clip/i);
        assert.deepEqual(body.parameters, {
          storageUri: `gs://private-test-bucket/studio-users/verified-owner/jobs/${jobId}/veo/`,
          sampleCount: 1,
          aspectRatio: "9:16",
          durationSeconds: 4,
          resolution: "720p",
        });
        return new Response(JSON.stringify({
          name: "projects/flow-test-project/locations/us-central1/publishers/google/models/veo-3.1-fast-generate-001/operations/op-1",
        }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (target.endsWith(":fetchPredictOperation")) {
        pollCalls++;
        const body = JSON.parse(options.body);
        assert.match(body.operationName, /operations\/op-1$/);
        return new Response(JSON.stringify({ done: true, response: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch ${target}`);
    }));

    await assert.rejects(
      prepareProductionJob({ userId: "verified-owner", jobId }),
      /vertex-auth-unavailable/,
    );
    assert.equal(store.get(jobId).videoAttemptCharged, undefined);
    assert.equal(store.get(jobId).videoStartLeaseUntil, undefined);
    assert.equal(quota.size, 0);
    assert.equal(startCalls, 0);

    await prepareProductionJob({ userId: "verified-owner", jobId });
    const result = store.get(jobId);
    assert.equal(result.stage, "ready_for_render");
    assert.equal(result.footage.kind, "ai-video");
    assert.equal(result.footage.provider, "vertex-ai");
    assert.equal(result.footage.model, "veo-3.1-fast-generate-001");
    assert.equal(result.footage.durationSeconds, 4);
    assert.equal(result.footage.resolution, "720p");
    assert.equal(result.videoOperationName.endsWith("/operations/op-1"), true);
    assert.equal(quota.values().next().value.seconds, 4);
    assert.equal(tokenCalls, 2);
    assert.equal(startCalls, 1);
    assert.equal(pollCalls, 1);

    const res = response();
    await handleProductionJobRequest(
      { method: "GET", path: `/api/studio/jobs/${jobId}`, body: {} },
      res,
      "verified-owner",
    );
    assert.equal(res.code, 200);
    assert.equal(res.body.job.footage.provider, "vertex-ai");
    assert.equal(res.body.job.footage.bucket, undefined);
    assert.equal(res.body.job.footage.object, undefined);
    assert.equal(res.body.job.footage.operationName, undefined);
  } finally {
    for (const stub of stubs.reverse()) stub.mock.restore();
    const values = {
      GOOGLE_CLOUD_PROJECT: savedEnv.project,
      FLOW_STUDIO_VERTEX_LOCATION: savedEnv.location,
      FLOW_STUDIO_VIDEO_MODEL: savedEnv.model,
      FLOW_STUDIO_VIDEO_DURATION: savedEnv.duration,
      FLOW_STUDIO_VIDEO_RESOLUTION: savedEnv.resolution,
      FLOW_STUDIO_MEDIA_BUCKET: savedEnv.bucket,
      FLOW_STUDIO_VIDEO_POLL_MS: savedEnv.poll,
    };
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("Veo retry resumes a stored operation without starting another paid generation", async () => {
  const jobId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const savedEnv = {
    project: process.env.GOOGLE_CLOUD_PROJECT,
    location: process.env.FLOW_STUDIO_VERTEX_LOCATION,
    model: process.env.FLOW_STUDIO_VIDEO_MODEL,
    duration: process.env.FLOW_STUDIO_VIDEO_DURATION,
    resolution: process.env.FLOW_STUDIO_VIDEO_RESOLUTION,
    bucket: process.env.FLOW_STUDIO_MEDIA_BUCKET,
    poll: process.env.FLOW_STUDIO_VIDEO_POLL_MS,
  };
  process.env.GOOGLE_CLOUD_PROJECT = "flow-test-project";
  process.env.FLOW_STUDIO_VERTEX_LOCATION = "us-central1";
  process.env.FLOW_STUDIO_VIDEO_MODEL = "veo-3.1-generate-001";
  process.env.FLOW_STUDIO_VIDEO_DURATION = "6";
  process.env.FLOW_STUDIO_VIDEO_RESOLUTION = "1080p";
  process.env.FLOW_STUDIO_MEDIA_BUCKET = "private-test-bucket";
  process.env.FLOW_STUDIO_VIDEO_POLL_MS = "0";

  const operationName =
    "projects/flow-test-project/locations/us-central1/publishers/google/models/veo-3.1-generate-001/operations/existing-op";
  const ambiguousJobId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const projectSnapshot = {
    ...productionProject,
    production: {
      generateNarration: false,
      generateVisuals: false,
      generateFootage: true,
    },
  };
  const store = new Map([
    [jobId, {
      userId: "verified-owner",
      projectId: "project-video-retry",
      status: "running",
      stage: "generating_video",
      progress: 10,
      videoAttemptCharged: true,
      videoOperationName: operationName,
      projectSnapshot,
    }],
    [ambiguousJobId, {
      userId: "verified-owner",
      projectId: "project-video-ambiguous",
      status: "running",
      stage: "generating_video",
      progress: 10,
      videoAttemptCharged: true,
      videoStartState: "dispatching",
      videoStartLeaseUntil: new Date(Date.now() - 1),
      projectSnapshot,
    }],
  ]);
  const mp4 = Buffer.from("retried-veo-mp4");
  const videoObject = {
    name: `studio-users/verified-owner/jobs/${jobId}/veo/result.mp4`,
    async getMetadata() { return [{ size: String(mp4.length) }]; },
  };
  const stubs = [];
  let startCalls = 0;
  try {
    stubs.push(mock.method(getFirestore(), "collection", (name) => {
      if (name === "studio_users") return {
        doc() {
          return { collection() { return { doc(id) {
            return {
              id,
              kind: "job",
              async get() {
                const value = store.get(id);
                return { exists: Boolean(value), data: () => value, get: (key) => value?.[key] };
              },
              async set(value, options) {
                const current = store.get(id) || {};
                store.set(id, options?.merge ? { ...current, ...value } : value);
              },
            };
          } }; } };
        },
      };
      if (name === "studio_video_usage")
        return { doc(id) { return { id, kind: "quota" }; } };
      throw new Error(`Unexpected collection ${name}`);
    }));
    stubs.push(mock.method(getFirestore(), "runTransaction", async (run) => run({
      async get(ref) {
        const value = store.get(ref.id);
        return { exists: Boolean(value), data: () => value, get: (key) => value?.[key] };
      },
      set(ref, value, options) {
        const current = store.get(ref.id) || {};
        store.set(ref.id, options?.merge ? { ...current, ...value } : value);
      },
    })));
    stubs.push(mock.method(getStorage(), "bucket", () => ({
      async getFiles() { return [[videoObject]]; },
    })));
    stubs.push(mock.method(global, "fetch", async (url) => {
      const target = String(url);
      if (target.startsWith("http://metadata.google.internal/"))
        return new Response(JSON.stringify({ access_token: "adc-token" }), {
          status: 200, headers: { "Content-Type": "application/json" },
        });
      if (target.endsWith(":predictLongRunning")) {
        startCalls++;
        throw new Error("retry must not start a new generation");
      }
      if (target.endsWith(":fetchPredictOperation"))
        return new Response(JSON.stringify({ done: true }), {
          status: 200, headers: { "Content-Type": "application/json" },
        });
      throw new Error(`Unexpected fetch ${target}`);
    }));

    await prepareProductionJob({ userId: "verified-owner", jobId });
    assert.equal(startCalls, 0);
    assert.equal(store.get(jobId).stage, "ready_for_render");
    assert.equal(store.get(jobId).footage.operationName, operationName);

    await prepareProductionJob({ userId: "verified-owner", jobId: ambiguousJobId });
    const ambiguous = store.get(ambiguousJobId);
    assert.equal(ambiguous.status, "failed");
    assert.equal(ambiguous.failure.code, "video_start_outcome_unknown");
    assert.equal(ambiguous.failure.retryable, false);
    assert.equal(startCalls, 0);
  } finally {
    for (const stub of stubs.reverse()) stub.mock.restore();
    for (const [key, value] of Object.entries({
      GOOGLE_CLOUD_PROJECT: savedEnv.project,
      FLOW_STUDIO_VERTEX_LOCATION: savedEnv.location,
      FLOW_STUDIO_VIDEO_MODEL: savedEnv.model,
      FLOW_STUDIO_VIDEO_DURATION: savedEnv.duration,
      FLOW_STUDIO_VIDEO_RESOLUTION: savedEnv.resolution,
      FLOW_STUDIO_MEDIA_BUCKET: savedEnv.bucket,
      FLOW_STUDIO_VIDEO_POLL_MS: savedEnv.poll,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("generated Veo footage is served only through the authenticated job path", async () => {
  const jobId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const bytes = Buffer.from("private-veo-video");
  const stubs = [];
  try {
    stubs.push(mock.method(getFirestore(), "collection", () => ({
      doc(userId) {
        assert.equal(userId, "verified-owner");
        return { collection() { return { doc(id) {
          assert.equal(id, jobId);
          return {
            async get() {
              return {
                exists: true,
                get(key) {
                  if (key !== "footage") return undefined;
                  return {
                    bucket: "private-test-bucket",
                    object: `studio-users/verified-owner/jobs/${jobId}/veo/result.mp4`,
                    mediaType: "video/mp4",
                  };
                },
              };
            },
          };
        } }; } };
      },
    })));
    stubs.push(mock.method(getStorage(), "bucket", () => ({
      file() { return { download: async () => [bytes] }; },
    })));

    const res = response();
    await handleProductionJobRequest(
      { method: "GET", path: `/api/studio/jobs/${jobId}/footage`, body: {} },
      res,
      "verified-owner",
    );
    assert.equal(res.code, 200);
    assert.deepEqual(res.body, bytes);
  } finally {
    for (const stub of stubs.reverse()) stub.mock.restore();
  }
});
