import express from "express";
import { verifyToken } from "../middlewares/authMiddleware.js";
import {
  requestResumeUploadUrl,
  confirmResumeUpload,
  getLatestResume,
  s3Webhook,
} from "../controllers/resumeController.js";

const router = express.Router();

// ── Machine-to-machine route (Lambda → Backend) ───────────────────────────
// No verifyToken here — Lambda has no JWT.
// Auth is done inside s3Webhook via "x-lambda-secret" header check.
router.post("/s3-webhook", s3Webhook);

// ── User-facing routes (require JWT) ─────────────────────────────────────
router.post("/upload-url", verifyToken, requestResumeUploadUrl);
router.post("/:id/confirm", verifyToken, confirmResumeUpload);  // kept as backup
router.get("/latest", verifyToken, getLatestResume);

export default router;
