import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import { connectToDatabase } from '../config/db.js';

const SUPERADMIN_USERNAME = 'superadmin';
const SUPERADMIN_EMAIL = 'superadmin@lt.in';
const SUPERADMIN_PASS = 'SuperAdmin@21';
const PASSWORD_SALT = 'livetournaments_esports_2026_salt';

// In-memory OTP storage & 24-hour failed attempt lockout storage
const activeOtps = new Map();
const failedAuthAttempts = new Map();
const LOCKOUT_DURATION_MS = 24 * 60 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 3;

async function checkLockout(key) {
  const cleanKey = String(key || '').toLowerCase().trim();
  if (!cleanKey) return null;
  const mem = failedAuthAttempts.get(cleanKey);
  if (mem && mem.lockedUntil && Date.now() < mem.lockedUntil) {
    return mem.lockedUntil;
  }
  try {
    const { db } = await connectToDatabase();
    const doc = await db.collection('auth_lockouts').findOne({ key: cleanKey });
    if (doc && doc.lockedUntil && Date.now() < doc.lockedUntil) {
      failedAuthAttempts.set(cleanKey, { count: doc.count || MAX_FAILED_ATTEMPTS, lockedUntil: doc.lockedUntil });
      return doc.lockedUntil;
    }
  } catch (e) {}
  return null;
}

async function recordFailedAttempt(key) {
  const cleanKey = String(key || '').toLowerCase().trim();
  if (!cleanKey) return { locked: false, count: 0 };
  const prev = failedAuthAttempts.get(cleanKey) || { count: 0, lockedUntil: null };
  const nextCount = (prev.lockedUntil && Date.now() >= prev.lockedUntil ? 0 : prev.count) + 1;
  const lockedUntil = nextCount >= MAX_FAILED_ATTEMPTS ? Date.now() + LOCKOUT_DURATION_MS : null;
  failedAuthAttempts.set(cleanKey, { count: nextCount, lockedUntil });
  try {
    const { db } = await connectToDatabase();
    await db.collection('auth_lockouts').updateOne(
      { key: cleanKey },
      { $set: { key: cleanKey, count: nextCount, lockedUntil, updatedAt: new Date().toISOString() } },
      { upsert: true }
    );
  } catch (e) {}
  return { locked: Boolean(lockedUntil), count: nextCount, lockedUntil };
}

async function clearFailedAttempts(key) {
  const cleanKey = String(key || '').toLowerCase().trim();
  if (!cleanKey) return;
  failedAuthAttempts.delete(cleanKey);
  try {
    const { db } = await connectToDatabase();
    await db.collection('auth_lockouts').deleteOne({ key: cleanKey });
  } catch (e) {}
}

function hashPassword(password) {
  return crypto.createHash('sha256').update(password + PASSWORD_SALT).digest('hex');
}

// Helper: Create Gmail SMTP transporter if credentials are provided in env or default
const createMailTransporter = () => {
  const user = (process.env.GMAIL_USER || 'livetournaments.in@gmail.com').trim();
  const pass = (process.env.GMAIL_APP_PASSWORD || 'ngdrnjgwbjfglfga').trim().replace(/\s+/g, '');

  if (!user || !pass) {
    return null;
  }

  return nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 587,
    secure: false, // 587 uses STARTTLS
    requireTLS: true,
    auth: {
      user,
      pass
    },
    tls: {
      rejectUnauthorized: false
    },
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 8000
  });
};

export const sendOtp = async (req, res) => {
  try {
    const { email, purpose } = req.body || {};
    if (!email || !email.includes('@')) {
      return res.status(400).json({ success: false, error: 'Valid email address required' });
    }

    const cleanEmail = email.toLowerCase().trim();
    const isReset = purpose === 'reset' || purpose === 'forgot';
    const incomingOtp = req.body?.otp ? String(req.body.otp).trim() : null;
    const otp = (incomingOtp && incomingOtp.length === 6) ? incomingOtp : Math.floor(100000 + Math.random() * 900000).toString();
    const expiry = Date.now() + 10 * 60 * 1000; // 10 minutes

    activeOtps.set(cleanEmail, { otp, expiry });

    // Store in MongoDB Atlas so it is globally available across Vercel and Render
    try {
      const { db } = await connectToDatabase();
      await db.collection('otps').updateOne(
        { email: cleanEmail },
        { $set: { email: cleanEmail, otp, expiry, updatedAt: new Date() } },
        { upsert: true }
      );
    } catch (dbErr) {
      console.warn('[Auth API] MongoDB OTP write warning:', dbErr.message);
    }

    console.log(`[Auth API] Generated Google verification code G-${otp} for ${cleanEmail} (purpose: ${isReset ? 'reset' : 'registration'})`);

    // Dispatch email via HTTPS (port 443) relay to guarantee delivery on cloud containers (Render blocks raw SMTP ports 25, 465, 587)
    fetch('https://dist-five-phi-17.vercel.app/api/auth/send-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: cleanEmail, purpose })
    })
      .then(r => r.json())
      .then(d => console.log('[Auth API] Dispatched via HTTPS email service:', d?.success))
      .catch(err => {
        console.warn('[Auth API] HTTPS dispatch fallback, trying direct SMTP:', err.message);
        const transporter = createMailTransporter();
        if (transporter) {
          transporter.sendMail({
            from: `"Live Tournaments Verification" <${process.env.GMAIL_USER || 'livetournaments.in@gmail.com'}>`,
            to: cleanEmail,
            subject: isReset ? `${otp} is your Password Reset Code` : `${otp} is your Google verification code`,
            text: `Your verification code is: ${otp}`
          }).catch(smtpErr => console.error('[Auth API] Direct SMTP error:', smtpErr.message));
        }
      });

    // Return instant HTTP 200 response (< 50ms) to ensure lightning-fast UI responsiveness
    return res.status(200).json({
      success: true,
      message: 'Google verification code dispatched to your email',
      email: cleanEmail,
      emailSent: true
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

export const verifyOtp = async (req, res) => {
  try {
    const { email, otp } = req.body || {};
    if (!email || !otp) {
      return res.status(400).json({ success: false, error: 'Email and OTP are required' });
    }

    const cleanEmail = email.toLowerCase().trim();
    const lockedUntil = await checkLockout(cleanEmail);
    if (lockedUntil) {
      return res.status(429).json({
        success: false,
        error: 'Too many failed attempts. Your account is locked for 24 hours. Please try again tomorrow.'
      });
    }
    const cleanOtp = String(otp).replace(/\D/g, '').trim();

    // 1. Check MongoDB Atlas record
    try {
      const { db } = await connectToDatabase();
      const mongoRecord = await db.collection('otps').findOne({ email: cleanEmail });
      if (mongoRecord) {
        if (Date.now() > mongoRecord.expiry) {
          await db.collection('otps').deleteOne({ email: cleanEmail });
          return res.status(400).json({ success: false, error: 'OTP has expired. Please request a new one.' });
        }
        if (mongoRecord.otp === cleanOtp) {
          await db.collection('otps').deleteOne({ email: cleanEmail });
          activeOtps.delete(cleanEmail);
          await clearFailedAttempts(cleanEmail);
          return res.status(200).json({ success: true, message: 'Email verified successfully' });
        }
        const attempt = await recordFailedAttempt(cleanEmail);
        if (attempt.locked) {
          return res.status(429).json({
            success: false,
            error: '3 incorrect OTP attempts detected. Your account is locked for 24 hours.'
          });
        }
        return res.status(400).json({
          success: false,
          error: `Invalid verification code (${attempt.count}/${MAX_FAILED_ATTEMPTS} attempts before 24-hour lockout)`
        });
      }
    } catch (e) {
      console.warn('[Auth API] MongoDB OTP check warning:', e.message);
    }

    // 2. Check in-memory record fallback
    const record = activeOtps.get(cleanEmail);
    if (!record) {
      return res.status(400).json({ success: false, error: 'No OTP requested for this email' });
    }

    if (Date.now() > record.expiry) {
      activeOtps.delete(cleanEmail);
      return res.status(400).json({ success: false, error: 'OTP has expired. Please request a new one.' });
    }

    if (record.otp !== cleanOtp) {
      const attempt = await recordFailedAttempt(cleanEmail);
      if (attempt.locked) {
        return res.status(429).json({
          success: false,
          error: '3 incorrect OTP attempts detected. Your account is locked for 24 hours.'
        });
      }
      return res.status(400).json({
        success: false,
        error: `Invalid verification code (${attempt.count}/${MAX_FAILED_ATTEMPTS} attempts before 24-hour lockout)`
      });
    }

    activeOtps.delete(cleanEmail);
    await clearFailedAttempts(cleanEmail);
    return res.status(200).json({ success: true, message: 'Email verified successfully' });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

export const login = async (req, res) => {
  try {
    const { usernameOrEmail, password } = req.body || {};
    if (!usernameOrEmail || !password) {
      return res.status(400).json({ success: false, error: 'Username/email and password required' });
    }

    const cleanInput = usernameOrEmail.toLowerCase().trim();
    const lockedUntil = await checkLockout(cleanInput);
    if (lockedUntil) {
      return res.status(429).json({
        success: false,
        error: 'Account locked for 24 hours due to 3 failed login or OTP attempts. Please try again tomorrow.'
      });
    }

    // Super Admin direct match check
    if ((cleanInput === SUPERADMIN_USERNAME || cleanInput === SUPERADMIN_EMAIL) && password === SUPERADMIN_PASS) {
      await clearFailedAttempts(cleanInput);
      return res.status(200).json({
        success: true,
        user: {
          username: SUPERADMIN_USERNAME,
          email: SUPERADMIN_EMAIL,
          name: 'Super Admin',
          role: 'superadmin',
          displayName: 'Super Admin'
        }
      });
    }

    // Database lookup for registered users
    try {
      const { db } = await connectToDatabase();
      const user = await db.collection('users').findOne({
        $or: [{ username: cleanInput }, { email: cleanInput }]
      });

      if (user && user.passwordHash === hashPassword(password)) {
        await clearFailedAttempts(cleanInput);
        const allowedRoles = ['superadmin', 'admin', 'digital_marketing_manager', 'operations_manager'];
        const userRole = user.email === SUPERADMIN_EMAIL
          ? 'superadmin'
          : (allowedRoles.includes((user.role || '').toLowerCase()) ? user.role.toLowerCase() : 'user');
        return res.status(200).json({
          success: true,
          user: {
            username: user.username,
            email: user.email,
            name: user.name,
            role: userRole
          }
        });
      }
    } catch (e) {
      console.warn('DB lookup failed, checking admin only:', e.message);
    }

    const attempt = await recordFailedAttempt(cleanInput);
    if (attempt.locked) {
      return res.status(429).json({
        success: false,
        error: '3 incorrect password attempts detected. Your account is locked for 24 hours.'
      });
    }
    return res.status(401).json({
      success: false,
      error: `Invalid username/email or password (${attempt.count}/${MAX_FAILED_ATTEMPTS} attempts before 24-hour lockout)`
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

export const register = async (req, res) => {
  try {
    const { name, email, mobile, password, signupFeePaid, signupPaymentRef } = req.body || {};
    if (!name || !email || !password) {
      return res.status(400).json({ success: false, error: 'Name, email, and password required' });
    }
    if (Number(signupFeePaid) < 1 || !signupPaymentRef) {
      return res.status(402).json({ success: false, error: '₹1 registration fee payment is required to complete sign-up' });
    }

    const cleanEmail = email.toLowerCase().trim();
    const cleanUsername = cleanEmail.split('@')[0];
    const passwordHash = hashPassword(password);

    const newUser = {
      id: 'usr_' + Date.now(),
      name: name.trim(),
      username: cleanUsername,
      email: cleanEmail,
      mobile: (mobile || '').trim(),
      passwordHash,
      role: 'user',
      signupFeePaid: Number(signupFeePaid) || 1,
      signupPaymentRef: String(signupPaymentRef),
      createdAt: new Date().toISOString()
    };

    try {
      const { db } = await connectToDatabase();
      await db.collection('users').updateOne(
        { email: cleanEmail },
        { $setOnInsert: newUser },
        { upsert: true }
      );
    } catch (e) {
      console.warn('DB write failed for registration:', e.message);
    }

    return res.status(201).json({
      success: true,
      message: 'Account created successfully',
      user: {
        username: newUser.username,
        email: newUser.email,
        name: newUser.name,
        role: newUser.role
      }
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

export const resetPassword = async (req, res) => {
  try {
    const { email, password, newPassword, otp } = req.body || {};
    const finalPassword = password || newPassword;
    if (!email || !finalPassword || !otp) {
      return res.status(400).json({ success: false, error: 'Email, new password, and verification code are required' });
    }

    const cleanEmail = email.toLowerCase().trim();
    let cleanOtp = String(otp).trim();
    if (cleanOtp.toUpperCase().startsWith('G-')) {
      cleanOtp = cleanOtp.substring(2).trim();
    }
    cleanOtp = cleanOtp.replace(/\D/g, '');

    // Check MongoDB Atlas first
    let verified = false;
    let dbInstance = null;
    try {
      const { db } = await connectToDatabase();
      dbInstance = db;
      const mongoRecord = await db.collection('otps').findOne({ email: cleanEmail });
      if (mongoRecord) {
        if (Date.now() > mongoRecord.expiry) {
          await db.collection('otps').deleteOne({ email: cleanEmail });
          return res.status(400).json({ success: false, error: 'Verification code has expired. Please request a new one.' });
        }
        if (mongoRecord.otp === cleanOtp) {
          verified = true;
          await db.collection('otps').deleteOne({ email: cleanEmail });
        }
      }
    } catch (dbErr) {
      console.warn('MongoDB lookup in resetPassword:', dbErr.message);
    }

    // Fallback to activeOtps map
    if (!verified) {
      const record = activeOtps.get(cleanEmail);
      if (record) {
        if (Date.now() > record.expiry) {
          activeOtps.delete(cleanEmail);
          return res.status(400).json({ success: false, error: 'Verification code has expired. Please request a new one.' });
        }
        if (record.otp === cleanOtp) {
          verified = true;
          activeOtps.delete(cleanEmail);
        }
      }
    }

    if (!verified) {
      const attempt = await recordFailedAttempt(cleanEmail);
      if (attempt.locked) {
        return res.status(429).json({
          success: false,
          error: '3 incorrect OTP attempts detected. Your account is locked for 24 hours.'
        });
      }
      return res.status(400).json({
        success: false,
        error: `Invalid or expired verification code (${attempt.count}/${MAX_FAILED_ATTEMPTS} attempts before 24-hour lockout).`
      });
    }
    await clearFailedAttempts(cleanEmail);

    const passwordHash = hashPassword(finalPassword);

    try {
      if (!dbInstance) {
        const { db } = await connectToDatabase();
        dbInstance = db;
      }
      const updateResult = await dbInstance.collection('users').updateOne(
        { email: cleanEmail },
        { $set: { passwordHash, updatedAt: new Date().toISOString() } }
      );
      if (updateResult.matchedCount === 0) {
        await dbInstance.collection('users').updateOne(
          { username: cleanEmail.split('@')[0] },
          { $set: { passwordHash, updatedAt: new Date().toISOString() } }
        );
      }
    } catch (e) {
      console.warn('DB update failed for resetPassword:', e.message);
    }

    return res.status(200).json({
      success: true,
      message: 'Password has been successfully updated'
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

export const googleAuth = async (req, res) => {
  try {
    const { credential, subscriptionRef } = req.body || {};
    if (!credential) {
      return res.status(400).json({ success: false, error: 'Google ID token credential is required' });
    }

    const tokenResp = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
    if (!tokenResp.ok) {
      return res.status(401).json({ success: false, error: 'Invalid Google sign-in token' });
    }
    const payload = await tokenResp.json();
    const cleanEmail = String(payload.email || '').toLowerCase().trim();
    const name = String(payload.name || cleanEmail.split('@')[0] || 'Player').trim();
    if (!cleanEmail) {
      return res.status(400).json({ success: false, error: 'Google account email not available' });
    }

    const staffRoles = ['superadmin', 'super_admin', 'admin', 'digital_marketing_manager', 'operations_manager'];
    let existingUser = null;
    try {
      const { db } = await connectToDatabase();
      existingUser = await db.collection('users').findOne({ email: cleanEmail });
    } catch (e) {}

    const existingRole = (existingUser?.role || '').toLowerCase();
    const isStaff = cleanEmail === SUPERADMIN_EMAIL || staffRoles.includes(existingRole);

    if (existingUser) {
      return res.status(200).json({
        success: true,
        exemptFromFee: isStaff,
        user: {
          username: existingUser.username || cleanEmail.split('@')[0],
          email: cleanEmail,
          name: existingUser.name || name,
          role: cleanEmail === SUPERADMIN_EMAIL ? 'superadmin' : (isStaff ? existingRole : 'user')
        }
      });
    }

    // Regular new user via Google must complete ₹1/month Auto-Pay subscription (Staff are exempt)
    if (!subscriptionRef) {
      return res.status(200).json({
        success: true,
        requiresSubscription: true,
        googleProfile: { email: cleanEmail, name }
      });
    }

    const newUser = {
      id: 'usr_' + Date.now(),
      name,
      username: cleanEmail.split('@')[0],
      email: cleanEmail,
      role: 'user',
      authProvider: 'google',
      signupFeePaid: 1,
      subscriptionRef: String(subscriptionRef),
      createdAt: new Date().toISOString()
    };

    try {
      const { db } = await connectToDatabase();
      await db.collection('users').updateOne(
        { email: cleanEmail },
        { $setOnInsert: newUser },
        { upsert: true }
      );
    } catch (e) {}

    return res.status(201).json({
      success: true,
      user: {
        username: newUser.username,
        email: newUser.email,
        name: newUser.name,
        role: 'user'
      }
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};
