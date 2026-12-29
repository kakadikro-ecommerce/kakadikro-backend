import mongoose from "mongoose";
import { BRAND_VIDEO_SOURCES, VIDEO_SOURCE } from "./brandVideo.utils.js";

const brandVideoSchema = new mongoose.Schema(
  {
    video: {
      source: {
        type: String,
        enum: BRAND_VIDEO_SOURCES,
        default: VIDEO_SOURCE.UPLOAD,
        trim: true,
      },
      url: {
        type: String,
        trim: true,
        default: null,
        required: function () {
          const source = this.video?.source || VIDEO_SOURCE.UPLOAD;
          return source === VIDEO_SOURCE.UPLOAD;
        },
      },
      externalUrl: {
        type: String,
        trim: true,
        default: null,
        required: function () {
          const source = this.video?.source;
          return (
            source === VIDEO_SOURCE.INSTAGRAM ||
            source === VIDEO_SOURCE.YOUTUBE
          );
        },
      },
      embedUrl: {
        type: String,
        trim: true,
        default: null,
        required: function () {
          const source = this.video?.source;
          return (
            source === VIDEO_SOURCE.INSTAGRAM ||
            source === VIDEO_SOURCE.YOUTUBE
          );
        },
      },
      altText: {
        type: String,
        trim: true,
        default: "",
      },
    },
    product: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
      index: true,
    },
    variantName: {
      type: String,
      trim: true,
      default: "",
    },
    sortOrder: {
      type: Number,
      default: 0,
      index: true,
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
  },
  { timestamps: true }
);

brandVideoSchema.index({ isActive: 1, sortOrder: 1, createdAt: -1 });

export default mongoose.model("BrandVideo", brandVideoSchema);
