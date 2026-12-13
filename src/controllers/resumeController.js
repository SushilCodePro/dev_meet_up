import crypto from "crypto";
import Resume from "../models/resumeModel.js";
import redisClient from "../config/redis.js";
import { enqueueResumeProcessing } from "../jobs/resumeQueue.js";
import { createAppError } from "../utils/AppError.js";
import { catchAsync } from "../utils/catchAsync.js";
import {
  createUploadPresignedUrl,
  createDownloadPresignedUrl,
  getS3ObjectMetadata,
  deleteS3Object,          // ← new: to delete oversized PDFs
} from "../utils/s3Helper.js";
import { createCloudinaryUploadSignature } from "../utils/cloudinaryHelper.js";

const useCloudinary = () => process.env.STORAGE_PROVIDER === "cloudinary";

const MAX_RESUME_BYTES = 5 * 1024 * 1024; // 5 MB
const URL_EXPIRY_SECONDS = 300; // 5 minutes
const RESUME_CACHE_TTL_SECONDS = 3600; // 1 hour

const getResumeCacheKey = (userId) => `resume:latest:${userId}`;

async function invalidateResumeCache(userId) {
  if (!redisClient?.isReady) return;
  try {
    await redisClient.del(getResumeCacheKey(userId));
  } catch (err) {
    console.warn("Redis resume cache del warning:", err.message);
  }
}

// POST /user/resume/upload-url
export const requestResumeUploadUrl = catchAsync(async (req, res, next) => {
  const userId = req.user.id;
  const { fileName, contentType = "application/pdf", sha256 } = req.body;

  if (!fileName || typeof fileName !== "string") {
    return next(createAppError("fileName is required", 400));
  }

  if (contentType !== "application/pdf") {
    return next(createAppError("Only application/pdf resumes are allowed", 400));
  }

  const normalizedHash =
    typeof sha256 === "string" && sha256.trim() ? sha256.trim().toLowerCase() : undefined;

  // Idempotency check (mirrors patient document sha256 dedup)
  if (normalizedHash) {
    const existing = await Resume.findOne({
      userId,
      sha256: normalizedHash,
      status: { $ne: "FAILED" },
    });

    if (existing) {
      return res.status(200).json({
        message: "Identical resume already exists",
        duplicate: true,
        resume: existing,
      });
    }
  }

  const docId = crypto.randomUUID();
  const s3Key = `resumes/${userId}/${docId}.pdf`;

  const resume = await Resume.create({
    userId,
    s3Key,
    ...(normalizedHash ? { sha256: normalizedHash } : {}),
    fileName: fileName.trim(),
    contentType,
    status: "PENDING_UPLOAD",
  });

  if (useCloudinary()) {
    const cloudinaryUpload = createCloudinaryUploadSignature({ publicId: s3Key });
    return res.status(201).json({
      message: "Signed Cloudinary upload payload generated",
      duplicate: false,
      provider: "cloudinary",
      resumeId: resume._id,
      s3Key,
      cloudinaryUpload,
      expiresIn: URL_EXPIRY_SECONDS,
    });
  }

  const uploadUrl = await createUploadPresignedUrl({
    key: s3Key,
    contentType,
    expiresIn: URL_EXPIRY_SECONDS,
  });

  res.status(201).json({
    message: "Pre-signed upload URL generated",
    duplicate: false,
    provider: "s3",
    resumeId: resume._id,
    s3Key,
    uploadUrl,
    expiresIn: URL_EXPIRY_SECONDS,
  });
});

// POST /user/resume/:id/confirm
export const confirmResumeUpload = catchAsync(async (req, res, next) => {
  const userId = req.user.id;
  const { id } = req.params;

  const resume = await Resume.findOne({ _id: id, userId });
  if (!resume) {
    return next(createAppError("Resume record not found", 404));
  }

  let size = 0;

  if (useCloudinary()) {
    const { secureUrl, bytes } = req.body || {};
    if (!secureUrl || typeof secureUrl !== "string") {
      return next(createAppError("secureUrl is required for Cloudinary confirm", 400));
    }
    size = Number(bytes) || 0;
    if (size <= 0 || size > MAX_RESUME_BYTES) {
      return next(createAppError("Uploaded PDF must be between 1 byte and 5 MB", 400));
    }
    resume.fileUrl = secureUrl;
  } else {
    let metadata;
    try {
      metadata = await getS3ObjectMetadata({ key: resume.s3Key });
    } catch (err) {
      if (err?.name === "NotFound" || err?.$metadata?.httpStatusCode === 404) {
        return next(createAppError("File has not been uploaded to S3 yet", 400));
      }
      throw err;
    }

    size = metadata.ContentLength || 0;
    if (size <= 0 || size > MAX_RESUME_BYTES) {
      return next(createAppError("Uploaded PDF must be between 1 byte and 5 MB", 400));
    }
  }

  resume.fileSizeBytes = size;
  resume.status = "QUEUED"; // Mark in DB - QUEUED 
  await resume.save();

  await invalidateResumeCache(userId);
  await enqueueResumeProcessing({
    resumeId: resume._id.toString(),
    userId,
    s3Key: resume.s3Key,
  });

  res.status(200).json({
    message: "Resume upload confirmed and queued for processing",
    resume,
  });
});

// GET /user/resume/latest
export const getLatestResume = catchAsync(async (req, res, next) => {
  const userId = req.user.id;
  const cacheKey = getResumeCacheKey(userId);

  let resumeData = null;
  let cacheHit = false;

  if (redisClient?.isReady) {
    try {
      const cached = await redisClient.get(cacheKey);
      if (cached) {
        resumeData = JSON.parse(cached);
        cacheHit = true;
      }
    } catch (err) {
      console.warn("Redis resume cache get warning:", err.message);
    }
  }

  if (!resumeData) {
    const resumeDoc = await Resume.findOne({ userId }).sort({ createdAt: -1 }).lean();
    if (!resumeDoc) {
      return next(createAppError("No resume found for this user", 404));
    }
    resumeData = resumeDoc;

    if (redisClient?.isReady) {
      try {
        await redisClient.set(cacheKey, JSON.stringify(resumeData), {
          EX: RESUME_CACHE_TTL_SECONDS,
        });
      } catch (err) {
        console.warn("Redis resume cache set warning:", err.message);
      }
    }
  }

  // Always sign a fresh 5-min downloadUrl so cached records never carry expired S3 URLs
  let downloadUrl = null;
  if (["QUEUED", "PROCESSING", "READY"].includes(resumeData.status)) {
    if (resumeData.fileUrl) {
      downloadUrl = resumeData.fileUrl;
    } else {
      downloadUrl = await createDownloadPresignedUrl({
        key: resumeData.s3Key,
        expiresIn: URL_EXPIRY_SECONDS,
      });
    }
  }

  res.status(200).json({
    message: "Latest resume fetched",
    cached: cacheHit,
    resume: resumeData,
    downloadUrl,
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /user/resume/s3-webhook   (called by Lambda — NO verifyToken)
//
// Lambda sends:  { s3Key: "resumes/userId/uuid.pdf", size: 102400 }
// Header:        x-lambda-secret: <LAMBDA_WEBHOOK_SECRET from .env>
//
// Flow:
//  1. Validate shared secret header
//  2. Find Resume in MongoDB by s3Key
//  3. If size > 5 MB → delete from S3 + mark FAILED
//  4. If already QUEUED/PROCESSING/READY → skip (idempotent)
//  5. Mark QUEUED + save size → invalidate Redis → enqueue BullMQ job
// ─────────────────────────────────────────────────────────────────────────────
export const s3Webhook = catchAsync(async (req, res, next) => {
  // ── 1. Shared-secret auth (replaces JWT for machine-to-machine calls) ──────
  const incomingSecret = req.headers["x-lambda-secret"];
  if (!incomingSecret || incomingSecret !== process.env.LAMBDA_WEBHOOK_SECRET) {
    return next(createAppError("Unauthorized", 401));
  }

  // ── 2. Parse body sent by Lambda ──────────────────────────────────────────
  const { s3Key, size } = req.body;

  if (!s3Key || typeof s3Key !== "string") {
    return next(createAppError("s3Key is required", 400));
  }

  const fileSize = Number(size) || 0;

  // ── 3. Find the Resume record in MongoDB ──────────────────────────────────
  //   Lambda knows the s3Key from the S3 event — that's our link back to MongoDB
  const resume = await Resume.findOne({ s3Key });

  if (!resume) {
    // S3 key doesn't match any resume record — probably a stray upload, ignore
    console.warn(`[s3Webhook] No resume record found for s3Key=${s3Key}`);
    return res.status(200).json({ message: "No matching resume record — skipped" });
  }

  const userId = resume.userId.toString();

  // ── 4. Oversized file? Delete from S3 + mark FAILED ──────────────────────
  if (fileSize > MAX_RESUME_BYTES) {
    await deleteS3Object({ key: s3Key });          // remove bad file from S3

    resume.status = "FAILED";
    resume.failureReason = `File size ${fileSize} bytes exceeds 5 MB limit`;
    await resume.save();

    await invalidateResumeCache(userId);

    console.warn(`[s3Webhook] Oversized PDF deleted: ${s3Key} (${fileSize} bytes)`);
    return res.status(200).json({ message: "Oversized file deleted and marked FAILED" });
  }

  // ── 5. Idempotency guard — already past PENDING_UPLOAD? skip ─────────────
  //   This handles the case where /confirm was also called (double-trigger)
  if (["QUEUED", "PROCESSING", "READY"].includes(resume.status)) {
    console.info(`[s3Webhook] Resume ${resume._id} already ${resume.status} — skipping`);
    return res.status(200).json({ message: `Already ${resume.status} — skipped` });
  }

  // ── 6. Mark QUEUED + persist file size ───────────────────────────────────
  resume.fileSizeBytes = fileSize;
  resume.status = "QUEUED";
  await resume.save();

  // ── 7. Bust Redis cache so next poll returns fresh QUEUED status ──────────
  await invalidateResumeCache(userId);

  // ── 8. Push job onto BullMQ → resumeWorker will pick it up ───────────────
  await enqueueResumeProcessing({
    resumeId: resume._id.toString(),
    userId,
    s3Key,
  });

  console.info(`[s3Webhook] Resume ${resume._id} queued for processing`);
  res.status(200).json({ message: "Resume queued for processing", resumeId: resume._id });
});
