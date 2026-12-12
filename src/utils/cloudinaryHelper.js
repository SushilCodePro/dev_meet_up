import cloudinary from "../config/cloudinary.js";
import streamifier from "streamifier";

/**
 * Uploads a buffer (e.g. profile photo) to Cloudinary via stream.
 */
export const uploadToCloudinary = (buffer, folder = "dev-meet-up") => {
  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      { folder },
      (error, result) => {
        if (error) return reject(error);
        resolve(result);
      }
    );
    streamifier.createReadStream(buffer).pipe(uploadStream);
  });
};

/**
 * Generates a signed direct-upload payload for Cloudinary (mirrors S3 pre-signed PUT).
 * The browser POSTs FormData directly to `uploadUrl` without touching Express.
 */
export const createCloudinaryUploadSignature = ({ publicId }) => {
  const timestamp = Math.round(Date.now() / 1000);
  const paramsToSign = {
    timestamp,
    public_id: publicId,
  };

  const signature = cloudinary.utils.api_sign_request(
    paramsToSign,
    process.env.CLOUDINARY_SECRET
  );

  const { cloud_name, api_key } = cloudinary.config();

  return {
    uploadUrl: `https://api.cloudinary.com/v1_1/${cloud_name}/raw/upload`,
    signature,
    timestamp,
    apiKey: api_key,
    publicId,
    resourceType: "raw",
  };
};

/**
 * Downloads a PDF from Cloudinary as a Buffer (for worker processing).
 * Falls back to a signed private_download_url if public PDF delivery returns 401/403.
 */
export const getCloudinaryBuffer = async ({ url, publicId }) => {
  let response = await fetch(url);
  if ((response.status === 401 || response.status === 403) && publicId) {
    const signedUrl = cloudinary.utils.private_download_url(publicId, "", {
      resource_type: "raw",
      type: "upload",
      expires_at: Math.round(Date.now() / 1000) + 300,
    });
    response = await fetch(signedUrl);
  }
  if (!response.ok) {
    throw new Error(`Failed to download PDF from Cloudinary: ${response.status}`);
  }
  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer);
};
