import { protect } from "../../middlewares/auth.js";
import { authorizeRoles } from "../../middlewares/role-access.js";
import validateRequest from "../../middlewares/validate-request.js";
import { loginAdmin, logoutAdmin } from "./auth.controller.js";
import { loginValidation } from "./admin.validation.js";
import express from "express";
import rateLimit from "express-rate-limit";

const router = express.Router();

const adminAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many login attempts. Please try again later.",
  },
});

router.post("/login", adminAuthLimiter, validateRequest(loginValidation), loginAdmin);
router.post("/logout", protect, authorizeRoles("admin", "super_admin"), logoutAdmin);

export default router;