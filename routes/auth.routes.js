import { Router } from 'express';
import {
  login,
  register,
  sendOtp,
  verifyOtp,
  resetPassword,
  createStaffAccount,
  googleAuth
} from '../controllers/auth.controller.js';

const router = Router();

router.post('/login', login);
router.post('/register', register);
router.post('/send-otp', sendOtp);
router.post('/verify-otp', verifyOtp);
router.post('/reset-password', resetPassword);
router.post('/staff', createStaffAccount);
router.post('/google', googleAuth);

export default router;
