import test, { describe, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

process.env.AWS_S3_BUCKET_NAME = process.env.AWS_S3_BUCKET_NAME || "test-bucket";
process.env.AWS_REGION = process.env.AWS_REGION || "ap-south-1";
process.env.AWS_ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID || "test-access-key";
process.env.AWS_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY || "test-secret-key";

import BrandVideo from "../src/modules/brandVideo/brandVideo.model.js";
import Product from "../src/modules/product/product.model.js";
import { s3 } from "../src/config/s3.js";
import {
  extractInstagramReelCode,
  extractYouTubeVideoId,
  normalizeExternalVideoUrl,
} from "../src/modules/brandVideo/brandVideo.utils.js";
import {
  createBrandVideoValidation,
  updateBrandVideoValidation,
} from "../src/modules/brandVideo/brandVideo.validation.js";
import * as brandVideoService from "../src/modules/brandVideo/brandVideo.service.js";
import * as brandVideoController from "../src/modules/brandVideo/brandVideo.controller.js";

const validProductId = new mongoose.Types.ObjectId().toString();

const makeProductDoc = (overrides = {}) => ({
  _id: new mongoose.Types.ObjectId(validProductId),
  name: "Test Product",
  slug: "test-product",
  isActive: true,
  images: [],
  variants: [{ name: "250g", price: 299, mrp: 399 }],
  ...overrides,
});

describe("brandVideo.utils", () => {
  test("extracts YouTube video IDs from supported formats and rejects invalid inputs", () => {
    assert.equal(
      extractYouTubeVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
      "dQw4w9WgXcQ"
    );
    assert.equal(
      extractYouTubeVideoId("https://youtu.be/dQw4w9WgXcQ?si=abc123"),
      "dQw4w9WgXcQ"
    );
    assert.equal(
      extractYouTubeVideoId("https://www.youtube.com/shorts/dQw4w9WgXcQ/"),
      "dQw4w9WgXcQ"
    );
    assert.equal(
      extractYouTubeVideoId("https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=12s"),
      "dQw4w9WgXcQ"
    );

    assert.equal(
      extractYouTubeVideoId('<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ"></iframe>'),
      null
    );
    assert.equal(extractYouTubeVideoId("https://vimeo.com/123456789"), null);
    assert.equal(extractYouTubeVideoId("https://evil.com/watch?v=dQw4w9WgXcQ"), null);
    assert.equal(extractYouTubeVideoId("https://www.youtube.com/watch?v=short"), null);
  });

  test("extracts Instagram Reel codes and rejects non-reel or invalid URLs", () => {
    assert.equal(
      extractInstagramReelCode("https://www.instagram.com/reel/C8xYz12AbCd/"),
      "C8xYz12AbCd"
    );
    assert.equal(
      extractInstagramReelCode("https://instagram.com/reels/C8xYz12AbCd?igsh=xyz"),
      "C8xYz12AbCd"
    );
    assert.equal(
      extractInstagramReelCode("https://m.instagram.com/reel/C8xYz12AbCd"),
      "C8xYz12AbCd"
    );

    assert.equal(extractInstagramReelCode("https://www.instagram.com/p/C8xYz12AbCd/"), null);
    assert.equal(extractInstagramReelCode("https://www.instagram.com/kakadikro/"), null);
    assert.equal(extractInstagramReelCode("https://facebook.com/reel/123456789"), null);
  });

  test("normalizes external video URLs to safe embed URLs", () => {
    assert.deepEqual(
      normalizeExternalVideoUrl("youtube", "https://youtu.be/dQw4w9WgXcQ"),
      {
        externalUrl: "https://youtu.be/dQw4w9WgXcQ",
        embedUrl: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
      }
    );

    assert.deepEqual(
      normalizeExternalVideoUrl("instagram", "https://www.instagram.com/reel/C8xYz12AbCd/"),
      {
        externalUrl: "https://www.instagram.com/reel/C8xYz12AbCd/",
        embedUrl: "https://www.instagram.com/reel/C8xYz12AbCd/embed",
      }
    );
  });
});

describe("BrandVideo Mongoose schema", () => {
  test("defaults source to upload and validates conditional fields", () => {
    const legacyDoc = new BrandVideo({
      video: { url: "uploads/legacy-video.mp4", altText: "Legacy" },
      product: validProductId,
    });
    assert.equal(legacyDoc.video.source, "upload");
    assert.equal(legacyDoc.validateSync(), undefined);

    const missingUploadUrl = new BrandVideo({
      video: { source: "upload" },
      product: validProductId,
    });
    assert.ok(missingUploadUrl.validateSync()?.errors["video.url"]);

    const igDoc = new BrandVideo({
      video: {
        source: "instagram",
        externalUrl: "https://www.instagram.com/reel/C8xYz12AbCd/",
        embedUrl: "https://www.instagram.com/reel/C8xYz12AbCd/embed",
      },
      product: validProductId,
    });
    assert.equal(igDoc.validateSync(), undefined);

    const ytMissingEmbed = new BrandVideo({
      video: {
        source: "youtube",
        externalUrl: "https://youtu.be/dQw4w9WgXcQ",
      },
      product: validProductId,
    });
    assert.ok(ytMissingEmbed.validateSync()?.errors["video.embedUrl"]);
  });
});

describe("BrandVideo Joi validation", () => {
  test("validates create payloads for upload, instagram, and youtube", () => {
    const uploadRes = createBrandVideoValidation.validate({ productId: validProductId });
    assert.equal(uploadRes.error, undefined);
    assert.equal(uploadRes.value.source, "upload");

    const igRes = createBrandVideoValidation.validate({
      productId: validProductId,
      source: "instagram",
      externalUrl: "https://www.instagram.com/reel/C8xYz12AbCd/",
    });
    assert.equal(igRes.error, undefined);

    const ytRes = createBrandVideoValidation.validate({
      productId: validProductId,
      source: "youtube",
      externalUrl: "https://www.youtube.com/shorts/dQw4w9WgXcQ",
    });
    assert.equal(ytRes.error, undefined);

    const badDomain = createBrandVideoValidation.validate({
      productId: validProductId,
      source: "youtube",
      externalUrl: "https://vimeo.com/123456",
    });
    assert.ok(badDomain.error);
  });

  test("keeps update validation partial", () => {
    const partialRes = updateBrandVideoValidation.validate({ sortOrder: 5 });
    assert.equal(partialRes.error, undefined);

    const switchRes = updateBrandVideoValidation.validate({
      source: "youtube",
      externalUrl: "https://youtu.be/dQw4w9WgXcQ",
    });
    assert.equal(switchRes.error, undefined);
  });
});

describe("BrandVideo service & controller flows", () => {
  let deletedS3Keys;

  beforeEach(() => {
    deletedS3Keys = [];
    mock.method(s3, "send", async (command) => {
      if (command?.input?.Key) {
        deletedS3Keys.push(command.input.Key);
      }
      return {};
    });

    mock.method(Product, "findById", () => ({
      select: async () => makeProductDoc(),
    }));
  });

  afterEach(() => {
    mock.restoreAll();
  });

  test("creates uploaded, Instagram, and YouTube brand videos", async () => {
    const store = new Map();

    mock.method(BrandVideo, "create", async (data) => {
      const doc = {
        _id: new mongoose.Types.ObjectId(),
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      store.set(String(doc._id), doc);
      return doc;
    });

    mock.method(BrandVideo, "findById", (id) => {
      const doc = store.get(String(id)) || null;
      return {
        populate: async () =>
          doc ? { ...doc, product: makeProductDoc() } : null,
      };
    });

    const uploadCreated = await brandVideoService.createBrandVideo({
      file: { key: "uploads/test-upload.mp4" },
      payload: { productId: validProductId, source: "upload" },
      userId: validProductId,
    });
    assert.equal(uploadCreated.video.source, "upload");
    assert.ok(uploadCreated.video.url.includes("uploads/test-upload.mp4"));
    assert.equal(uploadCreated.video.externalUrl, null);
    assert.equal(uploadCreated.video.embedUrl, null);

    const igCreated = await brandVideoService.createBrandVideo({
      file: null,
      payload: {
        productId: validProductId,
        source: "instagram",
        externalUrl: "https://www.instagram.com/reel/C8xYz12AbCd/",
      },
      userId: validProductId,
    });
    assert.equal(igCreated.video.source, "instagram");
    assert.equal(igCreated.video.url, null);
    assert.equal(igCreated.video.externalUrl, "https://www.instagram.com/reel/C8xYz12AbCd/");
    assert.equal(igCreated.video.embedUrl, "https://www.instagram.com/reel/C8xYz12AbCd/embed");

    const ytCreated = await brandVideoService.createBrandVideo({
      file: null,
      payload: {
        productId: validProductId,
        source: "youtube",
        externalUrl: "https://youtu.be/dQw4w9WgXcQ",
      },
      userId: validProductId,
    });
    assert.equal(ytCreated.video.source, "youtube");
    assert.equal(ytCreated.video.url, null);
    assert.equal(ytCreated.video.externalUrl, "https://youtu.be/dQw4w9WgXcQ");
    assert.equal(ytCreated.video.embedUrl, "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ");
  });

  test("switches between sources and handles S3 deletion safely", async () => {
    const id = new mongoose.Types.ObjectId();
    const record = {
      _id: id,
      video: {
        source: "upload",
        url: "uploads/old-video.mp4",
        externalUrl: null,
        embedUrl: null,
        altText: "",
      },
      product: new mongoose.Types.ObjectId(validProductId),
      variantName: "",
      sortOrder: 0,
      isActive: true,
      save: async () => record,
    };

    mock.method(BrandVideo, "findById", (lookupId) => {
      assert.equal(String(lookupId), String(id));
      return {
        ...record,
        then: (resolve) => resolve(record),
        populate: async () => ({ ...record, product: makeProductDoc() }),
      };
    });

    // 1. Upload -> YouTube: deletes old S3 key
    const switchedToYt = await brandVideoService.updateBrandVideo(String(id), {
      file: null,
      payload: {
        source: "youtube",
        externalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      },
    });
    assert.equal(switchedToYt.video.source, "youtube");
    assert.deepEqual(deletedS3Keys, ["uploads/old-video.mp4"]);

    // 2. YouTube -> Instagram: does NOT call S3 deletion
    deletedS3Keys = [];
    const switchedToIg = await brandVideoService.updateBrandVideo(String(id), {
      file: null,
      payload: {
        source: "instagram",
        externalUrl: "https://www.instagram.com/reel/C8xYz12AbCd/",
      },
    });
    assert.equal(switchedToIg.video.source, "instagram");
    assert.deepEqual(deletedS3Keys, []);

    // 3. Instagram -> Upload without file: fails with 400
    await assert.rejects(
      () =>
        brandVideoService.updateBrandVideo(String(id), {
          file: null,
          payload: { source: "upload" },
        }),
      (err) => err.statusCode === 400
    );

    // 4. Instagram -> Upload with file: succeeds without deleting external URL
    const switchedToUpload = await brandVideoService.updateBrandVideo(String(id), {
      file: { key: "uploads/new-video.mp4" },
      payload: { source: "upload" },
    });
    assert.equal(switchedToUpload.video.source, "upload");
    assert.ok(switchedToUpload.video.url.includes("uploads/new-video.mp4"));
    assert.deepEqual(deletedS3Keys, []);

    // 5. Upload -> Upload (edit metadata only): retains existing S3 video
    const editedMeta = await brandVideoService.updateBrandVideo(String(id), {
      file: null,
      payload: { sortOrder: 3 },
    });
    assert.equal(editedMeta.sortOrder, 3);
    assert.equal(editedMeta.video.source, "upload");
    assert.deepEqual(deletedS3Keys, []);
  });

  test("deletes uploaded videos from S3 and skips S3 for external videos", async () => {
    const uploadDoc = {
      _id: new mongoose.Types.ObjectId(),
      video: { url: "uploads/legacy.mp4" }, // legacy without source
      deleteOne: async () => ({}),
    };
    const ytDoc = {
      _id: new mongoose.Types.ObjectId(),
      video: {
        source: "youtube",
        url: null,
        externalUrl: "https://youtu.be/dQw4w9WgXcQ",
        embedUrl: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
      },
      deleteOne: async () => ({}),
    };

    mock.method(BrandVideo, "findById", async (id) =>
      String(id) === String(uploadDoc._id) ? uploadDoc : ytDoc
    );

    await brandVideoService.deleteBrandVideo(String(uploadDoc._id));
    assert.deepEqual(deletedS3Keys, ["uploads/legacy.mp4"]);

    deletedS3Keys = [];
    await brandVideoService.deleteBrandVideo(String(ytDoc._id));
    assert.deepEqual(deletedS3Keys, []);
  });

  test("getPublicBrandVideos includes legacy upload, new upload, instagram, and youtube", async () => {
    const activeProduct = makeProductDoc();
    const docs = [
      {
        _id: new mongoose.Types.ObjectId(),
        sortOrder: 0,
        isActive: true,
        variantName: "",
        video: { url: "uploads/legacy.mp4", altText: "" },
        product: activeProduct,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        sortOrder: 1,
        isActive: true,
        variantName: "",
        video: {
          source: "instagram",
          url: null,
          externalUrl: "https://www.instagram.com/reel/C8xYz12AbCd/",
          embedUrl: "https://www.instagram.com/reel/C8xYz12AbCd/embed",
          altText: "",
        },
        product: activeProduct,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        sortOrder: 2,
        isActive: true,
        variantName: "",
        video: {
          source: "youtube",
          url: null,
          externalUrl: "https://youtu.be/dQw4w9WgXcQ",
          embedUrl: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
          altText: "",
        },
        product: activeProduct,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        sortOrder: 3,
        isActive: true,
        variantName: "",
        video: {
          source: "youtube",
          url: null,
          externalUrl: "https://youtu.be/dQw4w9WgXcQ",
          embedUrl: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
          altText: "",
        },
        product: null, // inactive/missing product should be filtered out
      },
    ];

    mock.method(BrandVideo, "find", () => ({
      sort: () => ({
        populate: async () => docs,
      }),
    }));

    const publicVideos = await brandVideoService.getPublicBrandVideos();
    assert.equal(publicVideos.length, 3);
    assert.equal(publicVideos[0].video.source, "upload");
    assert.ok(publicVideos[0].video.url.includes("uploads/legacy.mp4"));
    assert.equal(publicVideos[1].video.source, "instagram");
    assert.equal(publicVideos[1].video.url, null);
    assert.equal(publicVideos[2].video.source, "youtube");
    assert.equal(publicVideos[2].video.url, null);
  });

  test("controller createBrandVideo handles JSON external request without S3 middleware", async () => {
    const createdDoc = {
      _id: new mongoose.Types.ObjectId(),
      video: {
        source: "youtube",
        url: null,
        externalUrl: "https://youtu.be/dQw4w9WgXcQ",
        embedUrl: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
        altText: "",
      },
      product: makeProductDoc(),
      variantName: "",
      sortOrder: 0,
      isActive: true,
    };

    mock.method(BrandVideo, "create", async () => createdDoc);
    mock.method(BrandVideo, "findById", () => ({
      populate: async () => createdDoc,
    }));

    const req = {
      headers: { "content-type": "application/json" },
      body: {
        source: "youtube",
        externalUrl: "https://youtu.be/dQw4w9WgXcQ",
        productId: validProductId,
      },
      user: { id: validProductId },
    };

    let statusCode = null;
    let responseBody = null;
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(body) {
        responseBody = body;
        return this;
      },
    };

    let nextErr = null;
    await brandVideoController.createBrandVideo(req, res, (err) => {
      nextErr = err;
    });

    assert.equal(nextErr, null);
    assert.equal(statusCode, 201);
    assert.equal(responseBody.success, true);
    assert.equal(responseBody.data.video.source, "youtube");
    assert.equal(
      responseBody.data.video.embedUrl,
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"
    );
  });
});
