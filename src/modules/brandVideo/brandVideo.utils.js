import { badRequest } from "../../shared/errors/http-error.js";

export const BRAND_VIDEO_SOURCES = ["upload", "instagram", "youtube"];

export const VIDEO_SOURCE = {
  UPLOAD: "upload",
  INSTAGRAM: "instagram",
  YOUTUBE: "youtube",
};

const YOUTUBE_ID_PATTERN = /^[a-zA-Z0-9_-]{11}$/;
const INSTAGRAM_SHORTCODE_PATTERN = /^[a-zA-Z0-9_-]{5,50}$/;

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
]);

const YOUTUBE_NOCOOKIE_HOSTS = new Set([
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

const INSTAGRAM_HOSTS = new Set([
  "instagram.com",
  "www.instagram.com",
  "m.instagram.com",
]);

const parseHttpUrl = (value) => {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed || /[<>\s]/.test(trimmed)) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
};

export const extractYouTubeVideoId = (value) => {
  const parsed = parseHttpUrl(value);
  if (!parsed) {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split("/").filter(Boolean);

  if (host === "youtu.be") {
    const candidate = segments[0];
    return candidate && YOUTUBE_ID_PATTERN.test(candidate) ? candidate : null;
  }

  if (YOUTUBE_NOCOOKIE_HOSTS.has(host)) {
    if (segments[0] === "embed" && segments[1] && YOUTUBE_ID_PATTERN.test(segments[1])) {
      return segments[1];
    }
    return null;
  }

  if (!YOUTUBE_HOSTS.has(host)) {
    return null;
  }

  if (parsed.pathname === "/watch") {
    const candidate = parsed.searchParams.get("v");
    return candidate && YOUTUBE_ID_PATTERN.test(candidate) ? candidate : null;
  }

  if (
    (segments[0] === "shorts" || segments[0] === "embed" || segments[0] === "live") &&
    segments[1] &&
    YOUTUBE_ID_PATTERN.test(segments[1])
  ) {
    return segments[1];
  }

  return null;
};

export const extractInstagramReelCode = (value) => {
  const parsed = parseHttpUrl(value);
  if (!parsed) {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (!INSTAGRAM_HOSTS.has(host)) {
    return null;
  }

  const segments = parsed.pathname.split("/").filter(Boolean);
  if (
    (segments[0] === "reel" || segments[0] === "reels") &&
    segments[1] &&
    INSTAGRAM_SHORTCODE_PATTERN.test(segments[1])
  ) {
    return segments[1];
  }

  return null;
};

export const normalizeExternalVideoUrl = (source, externalUrl) => {
  const trimmed = typeof externalUrl === "string" ? externalUrl.trim() : "";

  if (source === VIDEO_SOURCE.YOUTUBE) {
    const videoId = extractYouTubeVideoId(trimmed);
    if (!videoId) {
      throw badRequest("Please enter a valid YouTube video URL");
    }

    return {
      externalUrl: trimmed,
      embedUrl: `https://www.youtube-nocookie.com/embed/${videoId}`,
    };
  }

  if (source === VIDEO_SOURCE.INSTAGRAM) {
    const reelCode = extractInstagramReelCode(trimmed);
    if (!reelCode) {
      throw badRequest("Please enter a valid Instagram Reel URL");
    }

    return {
      externalUrl: trimmed,
      embedUrl: `https://www.instagram.com/reel/${reelCode}/embed`,
    };
  }

  throw badRequest("Unsupported external video source");
};
