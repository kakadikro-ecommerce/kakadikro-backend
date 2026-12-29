import Joi from "joi";
import { isValidObjectId } from "../../shared/errors/http-error.js";
import {
  BRAND_VIDEO_SOURCES,
  VIDEO_SOURCE,
  extractInstagramReelCode,
  extractYouTubeVideoId,
} from "./brandVideo.utils.js";

const objectIdSchema = Joi.string().custom((value, helpers) => {
  if (!isValidObjectId(value)) {
    return helpers.error("any.invalid");
  }

  return value;
}, "ObjectId validation");

const booleanFromForm = Joi.boolean().truthy("true").falsy("false");

const sourceSchema = Joi.string().trim().valid(...BRAND_VIDEO_SOURCES);

const instagramUrlSchema = Joi.string()
  .trim()
  .custom((value, helpers) => {
    if (!extractInstagramReelCode(value)) {
      return helpers.error("any.invalid");
    }

    return value;
  }, "Instagram Reel URL validation")
  .messages({
    "any.required": "Please enter an Instagram Reel URL",
    "string.empty": "Please enter an Instagram Reel URL",
    "any.invalid": "Please enter a valid Instagram Reel URL",
  });

const youtubeUrlSchema = Joi.string()
  .trim()
  .custom((value, helpers) => {
    if (!extractYouTubeVideoId(value)) {
      return helpers.error("any.invalid");
    }

    return value;
  }, "YouTube URL validation")
  .messages({
    "any.required": "Please enter a YouTube video URL",
    "string.empty": "Please enter a YouTube video URL",
    "any.invalid": "Please enter a valid YouTube video URL",
  });

const anyExternalUrlSchema = Joi.string()
  .trim()
  .custom((value, helpers) => {
    if (!extractInstagramReelCode(value) && !extractYouTubeVideoId(value)) {
      return helpers.error("any.invalid");
    }

    return value;
  }, "External video URL validation")
  .messages({
    "string.empty": "Please enter a valid Instagram Reel or YouTube URL",
    "any.invalid": "Please enter a valid Instagram Reel or YouTube URL",
  });

export const createBrandVideoValidation = Joi.object({
  source: sourceSchema.default(VIDEO_SOURCE.UPLOAD).messages({
    "any.only": "Video source must be upload, instagram, or youtube",
  }),
  externalUrl: Joi.when("source", {
    is: VIDEO_SOURCE.INSTAGRAM,
    then: instagramUrlSchema.required(),
    otherwise: Joi.when("source", {
      is: VIDEO_SOURCE.YOUTUBE,
      then: youtubeUrlSchema.required(),
      otherwise: Joi.string().trim().allow("", null).optional(),
    }),
  }),
  productId: objectIdSchema.required().messages({
    "any.required": "Please select a product",
    "any.invalid": "Please select a valid product",
  }),
  variantName: Joi.string().trim().allow("").max(120).default(""),
  sortOrder: Joi.number().integer().min(0).max(9999).default(0),
  isActive: booleanFromForm.default(true),
});

export const updateBrandVideoValidation = Joi.object({
  source: sourceSchema.optional().messages({
    "any.only": "Video source must be upload, instagram, or youtube",
  }),
  externalUrl: Joi.when("source", {
    is: VIDEO_SOURCE.INSTAGRAM,
    then: instagramUrlSchema.required(),
    otherwise: Joi.when("source", {
      is: VIDEO_SOURCE.YOUTUBE,
      then: youtubeUrlSchema.required(),
      otherwise: Joi.when("source", {
        is: VIDEO_SOURCE.UPLOAD,
        then: Joi.string().trim().allow("", null).optional(),
        otherwise: anyExternalUrlSchema.optional(),
      }),
    }),
  }),
  productId: objectIdSchema.optional().messages({
    "any.invalid": "Please select a valid product",
  }),
  variantName: Joi.string().trim().allow("").max(120).optional(),
  sortOrder: Joi.number().integer().min(0).max(9999).optional(),
  isActive: booleanFromForm.optional(),
}).min(1);
