import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { defineSecret } from "firebase-functions/params";
import OpenAI from "openai";
import * as logger from "firebase-functions/logger";
import { z } from "zod";

const studioKey = defineSecret("FLOW_STUDIO_OPENAI_KEY");

export const PRODUCTION_WORKER_TIMEOUT_SECONDS = 1800;
export const VIDEO_START_LEASE_MS = (PRODUCTION_WORKER_TIMEOUT_SECONDS + 60) * 1000;

const taskSchema = z.object({
  userId: z.string().min(1).max(128),
  jobId: z.string().uuid(),
}).strict();

function jobRef(userId: string, jobId: string) {
  return getFirestore()
    .collection("studio_users")
    .doc(userId)
    .collection("production_jobs")
    .doc(jobId);
}

type VideoAttemptDecision =
  | { kind: "charge" }
  | { kind: "resume"; operationName: string }
  | { kind: "in_progress" }
  | { kind: "unknown" };

function timestampMillis(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "object" && value !== null && "toMillis" in value) {
    const toMillis = (value as { toMillis?: unknown }).toMillis;
    if (typeof toMillis === "function") {
      const result = toMillis.call(value);
      return typeof result === "number" && Number.isFinite(result) ? result : 0;
    }
  }
  return 0;
}

/**
 * Decide whether a paid provider start can be submitted, resumed, or must be
 * reconciled. Once a start may have reached the provider, missing operation
 * identity is never permission to submit another billable request.
 */
export function decideVideoAttempt(
  current: Record<string, unknown>,
  now = Date.now(),
): VideoAttemptDecision {
  const operationName =
    typeof current.videoOperationName === "string"
      ? current.videoOperationName.trim()
      : "";
  if (operationName) return { kind: "resume", operationName };
  if (current.videoAttemptCharged !== true) return { kind: "charge" };

  const leaseUntil = timestampMillis(current.videoStartLeaseUntil);
  if (current.videoStartState === "dispatching" && leaseUntil > now)
    return { kind: "in_progress" };
  return { kind: "unknown" };
}

export type PaidArtifactAttemptDecision = "start" | "reuse" | "unknown";

/**
 * A charged synchronous provider request with no persisted artifact has an
 * ambiguous outcome. Reuse an artifact that is already durable; never issue
 * another paid request just because the prior response or upload was lost.
 */
export function decidePaidArtifactAttempt(
  attemptCharged: unknown,
  artifactExists: boolean,
): PaidArtifactAttemptDecision {
  if (artifactExists) return "reuse";
  return attemptCharged === true ? "unknown" : "start";
}

export async function markProductionJobRetriesExhausted(payload: unknown): Promise<void> {
  const parsed = taskSchema.safeParse(payload);
  if (!parsed.success) return;
  const ref = jobRef(parsed.data.userId, parsed.data.jobId);
  const db = getFirestore();
  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return;
    const current = snapshot.data() || {};
    if (["completed", "failed", "canceled"].includes(String(current.status))) return;
    const videoStartAmbiguous =
      current.videoAttemptCharged === true &&
      (typeof current.videoOperationName !== "string" || !current.videoOperationName.trim());
    transaction.set(ref, {
      status: "failed",
      stage: "failed",
      failure: videoStartAmbiguous
        ? { code: "video_start_outcome_unknown", retryable: false }
        : { code: "worker_retries_exhausted", retryable: true },
      ...(videoStartAmbiguous ? { videoStartState: "unknown" } : {}),
      updatedAt: new Date(),
    }, { merge: true });
  });
}

export async function prepareProductionJob(payload: unknown): Promise<void> {
  const task = taskSchema.parse(payload);
  const ref = jobRef(task.userId, task.jobId);
  const db = getFirestore();

  const claimed = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return { kind: "missing" as const };
    const data = snapshot.data() || {};
    if (["completed", "failed", "canceled"].includes(String(data.status)))
      return { kind: "terminal" as const };
    if (data.stage === "ready_for_render" || data.stage === "rendering" || data.stage === "packaging")
      return { kind: "ready" as const };

    transaction.set(ref, {
      stage: "preparing",
      status: "running",
      progress: Math.max(Number(data.progress || 0), 8),
      workerAttemptedAt: new Date(),
      updatedAt: new Date(),
    }, { merge: true });
    return { kind: "claimed" as const, snapshot: data.projectSnapshot };
  });

  if (claimed.kind !== "claimed") return;

  const snapshotSchema = z.object({
    brief: z.object({
      platform: z.string().min(1).max(80),
      tone: z.string().min(1).max(80),
      duration: z.number().int().min(6).max(60),
      look: z.enum(["ember", "ocean", "orchid"]),
    }),
    production: z.object({
      generateNarration: z.boolean(),
      generateVisuals: z.boolean(),
      generateFootage: z.boolean(),
    }).strict(),
    creative: z.object({
      title: z.string().min(1).max(100),
      caption: z.string().max(2200),
      hashtags: z.array(z.string().max(60)).max(12),
      scenes: z.array(z.object({
        label: z.string().min(1).max(40),
        text: z.string().max(140),
        narration: z.string().max(500),
        direction: z.string().max(500),
      })).min(3).max(8),
      workflow: z.array(z.object({
        title: z.string().min(1).max(80),
        detail: z.string().max(500),
        requiresApproval: z.boolean(),
      })).min(1).max(12),
    }),
  }).strict();

  const parsed = snapshotSchema.safeParse(claimed.snapshot);
  if (!parsed.success) {
    await ref.set({
      status: "failed",
      stage: "failed",
      failure: { code: "server_prepare_failed", retryable: false },
      updatedAt: new Date(),
    }, { merge: true });
    return;
  }

  const { brief, creative, production } = parsed.data;
  const narrationText = creative.scenes
    .map((scene) => scene.narration.trim())
    .filter(Boolean)
    .join("\n\n");
  const captionText = [creative.caption.trim(), creative.hashtags.join(" ").trim()]
    .filter(Boolean)
    .join("\n\n");
  const requiresApproval = creative.workflow.some((step) => step.requiresApproval);
  const estimatedNarrationWords = narrationText ? narrationText.split(/\s+/).length : 0;

  const manifest = {
    version: 1,
    title: creative.title,
    platform: brief.platform,
    tone: brief.tone,
    look: brief.look,
    durationSeconds: brief.duration,
    sceneCount: creative.scenes.length,
    narrationText,
    captionText,
    estimatedNarrationWords,
    requiresApproval,
    nextCapability: "local_render",
    preparedAt: new Date(),
  };

  let footage: Record<string, unknown> | null = null;
  if (production.generateFootage) {
    const projectId =
      process.env.GOOGLE_CLOUD_PROJECT ||
      process.env.GCLOUD_PROJECT ||
      process.env.GCP_PROJECT;
    const location = process.env.FLOW_STUDIO_VERTEX_LOCATION;
    const model = process.env.FLOW_STUDIO_VIDEO_MODEL;
    const durationSeconds = Number(process.env.FLOW_STUDIO_VIDEO_DURATION);
    const resolution = process.env.FLOW_STUDIO_VIDEO_RESOLUTION;
    const bucketName = process.env.FLOW_STUDIO_MEDIA_BUCKET;
    const validModel = ["veo-3.1-generate-001", "veo-3.1-fast-generate-001"].includes(model || "");
    const validDuration = [4, 6, 8].includes(durationSeconds);
    const validResolution = ["720p", "1080p"].includes(resolution || "");
    if (
      !projectId ||
      location !== "us-central1" ||
      !model ||
      !validModel ||
      !validDuration ||
      !resolution ||
      !validResolution ||
      !bucketName
    ) {
      await ref.set({
        status: "failed",
        stage: "failed",
        failure: { code: "video_not_configured", retryable: false },
        updatedAt: new Date(),
      }, { merge: true });
      return;
    }

    const outputPrefix = `studio-users/${task.userId}/jobs/${task.jobId}/veo/`;
    const outputStorageUri = `gs://${bucketName}/${outputPrefix}`;
    const tokenResponse = await fetch(
      "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
      { headers: { "Metadata-Flavor": "Google" } },
    );
    if (!tokenResponse.ok) throw new Error("vertex-auth-unavailable");
    const tokenJson = z.object({ access_token: z.string().min(1) }).parse(
      await tokenResponse.json(),
    );
    const endpoint =
      `https://${location}-aiplatform.googleapis.com/v1/projects/${projectId}/locations/${location}/publishers/google/models/${model}`;

    const admitted = await db.runTransaction(async (transaction) => {
      const latest = await transaction.get(ref);
      if (!latest.exists) return { kind: "missing" as const };
      const current = latest.data() || {};
      if (["completed", "failed", "canceled"].includes(String(current.status)))
        return { kind: "terminal" as const };
      const decision = decideVideoAttempt(current);
      if (decision.kind === "resume") {
        transaction.set(ref, {
          stage: "generating_video",
          videoStartState: "accepted",
          videoStartLeaseUntil: null,
          progress: Math.max(Number(current.progress || 0), 10),
          updatedAt: new Date(),
        }, { merge: true });
        return { kind: "ok" as const, operationName: decision.operationName };
      }
      if (decision.kind === "in_progress")
        return { kind: "in_progress" as const };
      if (decision.kind === "unknown") {
        transaction.set(ref, {
          status: "failed",
          stage: "failed",
          failure: { code: "video_start_outcome_unknown", retryable: false },
          videoStartState: "unknown",
          updatedAt: new Date(),
        }, { merge: true });
        return { kind: "unknown" as const };
      }
      const quota = db
        .collection("studio_video_usage")
        .doc(`${task.userId}_${new Date().toISOString().slice(0, 10)}`);
      const usage = await transaction.get(quota);
      const seconds = Number(usage.get("seconds") || 0);
      if (seconds + durationSeconds > 16) {
        transaction.set(ref, {
          status: "failed",
          stage: "failed",
          failure: { code: "video_daily_limit", retryable: false },
          updatedAt: new Date(),
        }, { merge: true });
        return { kind: "limit" as const };
      }
      transaction.set(quota, {
        userId: task.userId,
        seconds: seconds + durationSeconds,
        updatedAt: new Date(),
      }, { merge: true });
      transaction.set(ref, {
        videoAttemptCharged: true,
        videoStartState: "dispatching",
        videoStartLeaseUntil: new Date(Date.now() + VIDEO_START_LEASE_MS),
        stage: "generating_video",
        progress: Math.max(Number(current.progress || 0), 10),
        updatedAt: new Date(),
      }, { merge: true });
      return { kind: "ok" as const, operationName: null };
    });
    if (admitted.kind === "in_progress")
      throw new Error("video-start-in-progress");
    if (admitted.kind !== "ok") return;

    let operationName = admitted.operationName;
    if (!operationName) {
      const prompt = [
        "Create a cinematic portrait motion clip for a short-form vertical video.",
        `Creative title: ${creative.title}`,
        `Opening scene: ${creative.scenes[0]?.direction || creative.scenes[0]?.text || creative.title}`,
        `Tone: ${brief.tone}`,
        `Visual palette: ${brief.look}`,
        "Use natural camera movement, coherent physical motion, strong subject separation, and leave room for Flow to add readable text overlays.",
        "Do not render captions, UI, watermarks, logos, or fake product claims.",
      ].join("\n");
      const startResponse = await fetch(`${endpoint}:predictLongRunning`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenJson.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          instances: [{ prompt }],
          parameters: {
            storageUri: outputStorageUri,
            sampleCount: 1,
            aspectRatio: "9:16",
            durationSeconds,
            resolution,
          },
        }),
      });
      if (!startResponse.ok) throw new Error("vertex-video-start-failed");
      const startJson = z.object({ name: z.string().min(1) }).parse(
        await startResponse.json(),
      );
      operationName = startJson.name;
      await ref.set({
        videoOperationName: operationName,
        videoStartState: "accepted",
        videoStartLeaseUntil: null,
        updatedAt: new Date(),
      }, { merge: true });
    }

    while (true) {
      const latest = await ref.get();
      const latestData = latest.data() || {};
      if (!latest.exists || ["completed", "failed", "canceled"].includes(String(latestData.status)))
        return;

      const pollResponse = await fetch(`${endpoint}:fetchPredictOperation`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenJson.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ operationName }),
      });
      if (!pollResponse.ok) throw new Error("vertex-video-poll-failed");
      const pollJson = z.object({
        done: z.boolean().optional(),
        error: z.object({
          code: z.number().optional(),
          message: z.string().optional(),
        }).optional(),
      }).passthrough().parse(await pollResponse.json());
      if (pollJson.error) throw new Error("vertex-video-generation-failed");
      if (pollJson.done) break;
      await new Promise((resolve) =>
        setTimeout(resolve, Number(process.env.FLOW_STUDIO_VIDEO_POLL_MS || 10_000)),
      );
    }

    const bucket = getStorage().bucket(bucketName);
    const [files] = await bucket.getFiles({ prefix: outputPrefix });
    const videoFile = files.find((item) => item.name.toLowerCase().endsWith(".mp4"));
    if (!videoFile) throw new Error("vertex-video-output-missing");
    const [metadata] = await videoFile.getMetadata();
    footage = {
      kind: "ai-video",
      provider: "vertex-ai",
      model,
      durationSeconds,
      resolution,
      bucket: bucketName,
      object: videoFile.name,
      mediaType: "video/mp4",
      sizeBytes: Number(metadata.size || 0),
      operationName,
      generatedAt: new Date(),
    };
  }

  let visuals: Array<Record<string, unknown>> | null = null;
  if (production.generateVisuals && !production.generateFootage) {
    const model = process.env.FLOW_STUDIO_IMAGE_MODEL;
    const quality = process.env.FLOW_STUDIO_IMAGE_QUALITY;
    const bucketName = process.env.FLOW_STUDIO_MEDIA_BUCKET;
    const validQuality = ["low", "medium", "high", "xhigh", "max"].includes(quality || "");
    if (!model || !quality || !validQuality || !bucketName || !studioKey.value()) {
      await ref.set({
        status: "failed",
        stage: "failed",
        failure: { code: "visuals_not_configured", retryable: false },
        updatedAt: new Date(),
      }, { merge: true });
      return;
    }

    const bucket = getStorage().bucket(bucketName);
    const visualFiles = creative.scenes.map((_, sceneIndex) =>
      bucket.file(`studio-users/${task.userId}/jobs/${task.jobId}/scene-${String(sceneIndex).padStart(2, "0")}.webp`),
    );
    const existingVisuals = await Promise.all(
      visualFiles.map(async (file) => (await file.exists())[0]),
    );
    const allVisualsExist = existingVisuals.every(Boolean);
    const admitted = await db.runTransaction(async (transaction) => {
      const latest = await transaction.get(ref);
      if (!latest.exists) return "missing";
      const current = latest.data() || {};
      if (["completed", "failed", "canceled"].includes(String(current.status))) return "terminal";
      const decision = decidePaidArtifactAttempt(current.visualAttemptCharged, allVisualsExist);
      if (decision === "unknown") {
        transaction.set(ref, {
          status: "failed",
          stage: "failed",
          failure: { code: "visual_start_outcome_unknown", retryable: false },
          updatedAt: new Date(),
        }, { merge: true });
        return "unknown";
      }
      if (decision === "reuse") {
        transaction.set(ref, {
          stage: "generating_visuals",
          progress: Math.max(Number(current.progress || 0), 10),
          updatedAt: new Date(),
        }, { merge: true });
        return "reuse";
      }
      const quota = db
        .collection("studio_image_usage")
        .doc(`${task.userId}_${new Date().toISOString().slice(0, 10)}`);
      const usage = await transaction.get(quota);
      const count = Number(usage.get("count") || 0);
      const requested = creative.scenes.length;
      if (count + requested > 24) {
        transaction.set(ref, {
          status: "failed",
          stage: "failed",
          failure: { code: "visuals_daily_limit", retryable: false },
          updatedAt: new Date(),
        }, { merge: true });
        return "limit";
      }
      transaction.set(quota, {
        userId: task.userId,
        count: count + requested,
        updatedAt: new Date(),
      }, { merge: true });
      transaction.set(ref, {
        visualAttemptCharged: true,
        stage: "generating_visuals",
        progress: Math.max(Number(current.progress || 0), 10),
        updatedAt: new Date(),
      }, { merge: true });
      return "start";
    });
    if (admitted !== "start" && admitted !== "reuse") return;

    const openai = new OpenAI({
      apiKey: studioKey.value(),
      timeout: 150_000,
      maxRetries: 0,
    });
    const generated: Array<Record<string, unknown>> = new Array(creative.scenes.length);
    let nextScene = 0;
    let stopped = false;
    const generateScene = async () => {
      while (!stopped) {
        const sceneIndex = nextScene++;
        if (sceneIndex >= creative.scenes.length) return;
        const latest = await ref.get();
        const latestData = latest.data() || {};
        if (!latest.exists || ["completed", "failed", "canceled"].includes(String(latestData.status))) {
          stopped = true;
          return;
        }
        const scene = creative.scenes[sceneIndex];
        const objectName = `studio-users/${task.userId}/jobs/${task.jobId}/scene-${String(sceneIndex).padStart(2, "0")}.webp`;
        const file = bucket.file(objectName);
        const [alreadyExists] = await file.exists();
        if (!alreadyExists && admitted !== "start") {
          stopped = true;
          await ref.set({
            status: "failed",
            stage: "failed",
            failure: { code: "visual_artifact_missing_after_reuse", retryable: false },
            updatedAt: new Date(),
          }, { merge: true });
          return;
        }
        if (!alreadyExists) {
          const prompt = [
            "Create a cinematic portrait background image for a short-form vertical video.",
            `Creative title: ${creative.title}`,
            `Scene purpose: ${scene.label}`,
            `Shot direction: ${scene.direction}`,
            `On-screen idea: ${scene.text}`,
            `Tone: ${brief.tone}`,
            `Visual palette: ${brief.look}`,
            "Composition: 9:16 portrait framing with clear subject separation and room for readable text overlays.",
            "Do not render words, captions, UI, watermarks, logos, or fake product claims inside the image.",
          ].join("\n");
          const image = await openai.images.generate({
            model,
            prompt,
            size: "1024x1536",
            quality,
            output_format: "webp",
            n: 1,
          } as any);
          const base64 = image.data?.[0]?.b64_json;
          if (!base64) throw new Error("empty-scene-visual");
          const bytes = Buffer.from(base64, "base64");
          if (!bytes.length) throw new Error("empty-scene-visual");
          await file.save(bytes, {
            resumable: false,
            contentType: "image/webp",
            metadata: {
              cacheControl: "private, no-store",
              metadata: {
                flowJobId: task.jobId,
                provider: "openai",
                model,
                quality,
                sceneIndex: String(sceneIndex),
              },
            },
          });
        }
        const [metadata] = await file.getMetadata();
        generated[sceneIndex] = {
          kind: "ai",
          provider: "openai",
          model,
          quality,
          bucket: bucketName,
          object: objectName,
          mediaType: "image/webp",
          sizeBytes: Number(metadata.size || 0),
          sceneIndex,
          generatedAt: new Date(),
        };
      }
    };
    await Promise.all(Array.from({ length: Math.min(2, creative.scenes.length) }, generateScene));
    if (stopped) return;
    visuals = generated;
  }

  let narration: Record<string, unknown> | null = null;
  if (production.generateNarration) {
    const model = process.env.FLOW_STUDIO_TTS_MODEL;
    const voice = process.env.FLOW_STUDIO_TTS_VOICE;
    const bucketName = process.env.FLOW_STUDIO_MEDIA_BUCKET;
    if (!model || !voice || !bucketName || !studioKey.value()) {
      await ref.set({
        status: "failed",
        stage: "failed",
        failure: { code: "narration_not_configured", retryable: false },
        updatedAt: new Date(),
      }, { merge: true });
      return;
    }
    if (!narrationText || narrationText.length > 4096) {
      await ref.set({
        status: "failed",
        stage: "failed",
        failure: { code: "narration_input_invalid", retryable: false },
        updatedAt: new Date(),
      }, { merge: true });
      return;
    }

    const objectName = `studio-users/${task.userId}/jobs/${task.jobId}/narration.mp3`;
    const file = getStorage().bucket(bucketName).file(objectName);
    const [alreadyExists] = await file.exists();
    const admitted = await db.runTransaction(async (transaction) => {
      const latest = await transaction.get(ref);
      if (!latest.exists) return "missing";
      const current = latest.data() || {};
      if (["completed", "failed", "canceled"].includes(String(current.status))) return "terminal";
      const decision = decidePaidArtifactAttempt(current.narrationAttemptCharged, alreadyExists);
      if (decision === "unknown") {
        transaction.set(ref, {
          status: "failed",
          stage: "failed",
          failure: { code: "narration_start_outcome_unknown", retryable: false },
          updatedAt: new Date(),
        }, { merge: true });
        return "unknown";
      }
      if (decision === "reuse") {
        transaction.set(ref, {
          stage: "generating_narration",
          progress: Math.max(Number(current.progress || 0), 10),
          updatedAt: new Date(),
        }, { merge: true });
        return "reuse";
      }
      const quota = db
        .collection("studio_tts_usage")
        .doc(`${task.userId}_${new Date().toISOString().slice(0, 10)}`);
      const usage = await transaction.get(quota);
      const count = Number(usage.get("count") || 0);
      if (count >= 10) {
        transaction.set(ref, {
          status: "failed",
          stage: "failed",
          failure: { code: "narration_daily_limit", retryable: false },
          updatedAt: new Date(),
        }, { merge: true });
        return "limit";
      }
      transaction.set(quota, {
        userId: task.userId,
        count: count + 1,
        updatedAt: new Date(),
      }, { merge: true });
      transaction.set(ref, {
        narrationAttemptCharged: true,
        stage: "generating_narration",
        progress: Math.max(Number(current.progress || 0), 10),
        updatedAt: new Date(),
      }, { merge: true });
      return "start";
    });
    if (admitted !== "start" && admitted !== "reuse") return;

    if (admitted === "start") {
      const openai = new OpenAI({
        apiKey: studioKey.value(),
        timeout: 120_000,
        maxRetries: 0,
      });
      const speech = await openai.audio.speech.create({
        model,
        voice,
        input: narrationText,
        response_format: "mp3",
      } as any);
      const bytes = Buffer.from(await speech.arrayBuffer());
      if (!bytes.length) throw new Error("empty-narration");
      await file.save(bytes, {
        resumable: false,
        contentType: "audio/mpeg",
        metadata: {
          cacheControl: "private, no-store",
          metadata: {
            flowJobId: task.jobId,
            provider: "openai",
            model,
            voice,
          },
        },
      });
    }

    const [metadata] = await file.getMetadata();
    narration = {
      kind: "ai",
      provider: "openai",
      model,
      voice,
      bucket: bucketName,
      object: objectName,
      mediaType: "audio/mpeg",
      sizeBytes: Number(metadata.size || 0),
      disclosureRequired: true,
      generatedAt: new Date(),
    };
  }

  await db.runTransaction(async (transaction) => {
    const latest = await transaction.get(ref);
    if (!latest.exists) return;
    const current = latest.data() || {};
    if (["completed", "failed", "canceled"].includes(String(current.status))) return;
    transaction.set(ref, {
      manifest,
      footage,
      visuals,
      narration,
      status: "running",
      stage: "ready_for_render",
      progress: Math.max(Number(current.progress || 0), 15),
      updatedAt: new Date(),
    }, { merge: true });
  });
}

export const productionWorker = onTaskDispatched(
  {
    retryConfig: {
      maxAttempts: 3,
      minBackoffSeconds: 10,
      maxBackoffSeconds: 120,
    },
    rateLimits: {
      maxConcurrentDispatches: 2,
    },
    timeoutSeconds: PRODUCTION_WORKER_TIMEOUT_SECONDS,
    memory: "512MiB",
    secrets: [studioKey],
  },
  async (request) => {
    try {
      await prepareProductionJob(request.data);
    } catch (error) {
      logger.error("Production preparation failed", {
        category: error instanceof z.ZodError ? "invalid-task" : "worker-error",
        retryCount: request.retryCount,
      });
      if (request.retryCount >= 2) {
        await markProductionJobRetriesExhausted(request.data).catch(() =>
          logger.error("Could not mark exhausted production job"),
        );
      }
      throw error;
    }
  },
);
