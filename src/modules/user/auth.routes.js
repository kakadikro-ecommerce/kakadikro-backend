import express from "express";
import rateLimit from "express-rate-limit";
import validateRequest from "../../middlewares/validate-request.js";
import { loginValidation, registerValidation } from "./user.validation.js";
import { registerUser, loginUser, logoutUser } from "./auth.controller.js";
import { protect } from "../../middlewares/auth.js";
import { authorizeRoles } from "../../middlewares/role-access.js";

const router = express.Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many authentication attempts. Please try again later.",
  },
});

router.post("/register", authLimiter, validateRequest(registerValidation), registerUser);

router.post("/login", authLimiter, validateRequest(loginValidation), loginUser);

router.post("/logout", protect, authorizeRoles("user"), logoutUser);

export default router;