export const SUPPORT_MEDIA_COUNT = 4;
export const SUPPORT_MEDIA_BYTES = 12 * 1024 * 1024;
export const SUPPORT_MEDIA_MIME = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "video/mp4", "video/quicktime", "video/webm"] as const;
export const SUPPORT_VIDEO_BYTES = 8 * 1024 * 1024;
export const supportMediaByteLimit = (mime: string) => mime.startsWith("image/") ? 2 * 1024 * 1024 : SUPPORT_VIDEO_BYTES;
