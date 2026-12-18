import { Router } from 'express';

const router = Router();

const RAZORPAY_KEY_ID = (process.env.RAZORPAY_KEY_ID || 'rzp_test_TKSMD0fP2Rxjxc').trim();
const RAZORPAY_KEY_SECRET = (process.env.RAZORPAY_KEY_SECRET || '').trim();
let cachedMonthlyPlanId = (process.env.RAZORPAY_MONTHLY_PLAN_ID || '').trim();

function razorpayAuthHeader() {
  if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) return null;
  return 'Basic ' + Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString('base64');
}

// POST /api/payments/create-subscription — ₹1/month Razorpay Auto-Pay (UPI AutoPay / e-Mandate)
router.post('/create-subscription', async (req, res) => {
  try {
    const auth = razorpayAuthHeader();
    if (!auth) {
      return res.status(200).json({
        success: false,
        fallbackToOrder: true,
        keyId: RAZORPAY_KEY_ID,
        reason: 'RAZORPAY_KEY_SECRET not configured on server; using standard checkout fallback'
      });
    }

    if (!cachedMonthlyPlanId) {
      const planResp = await fetch('https://api.razorpay.com/v1/plans', {
        method: 'POST',
        headers: { Authorization: auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          period: 'monthly',
          interval: 1,
          item: {
            name: 'LiveTournaments.in Monthly Member Auto-Pay (₹1/month)',
            amount: 100,
            currency: 'INR',
            description: 'Mandatory ₹1 monthly recurring membership (exempt for staff)'
          }
        })
      });
      const planData = await planResp.json();
      if (planResp.ok && planData?.id) {
        cachedMonthlyPlanId = planData.id;
      } else {
        return res.status(200).json({
          success: false,
          fallbackToOrder: true,
          keyId: RAZORPAY_KEY_ID,
          reason: planData?.error?.description || 'Plan creation failed'
        });
      }
    }

    const subResp = await fetch('https://api.razorpay.com/v1/subscriptions', {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plan_id: cachedMonthlyPlanId,
        total_count: 120,
        quantity: 1,
        customer_notify: 1
      })
    });
    const subData = await subResp.json();
    if (!subResp.ok || !subData?.id) {
      return res.status(200).json({
        success: false,
        fallbackToOrder: true,
        keyId: RAZORPAY_KEY_ID,
        reason: subData?.error?.description || 'Subscription creation failed'
      });
    }

    return res.status(200).json({
      success: true,
      keyId: RAZORPAY_KEY_ID,
      subscriptionId: subData.id,
      planId: cachedMonthlyPlanId
    });
  } catch (err) {
    return res.status(200).json({
      success: false,
      fallbackToOrder: true,
      keyId: RAZORPAY_KEY_ID,
      reason: err.message
    });
  }
});

// POST /api/payments/create-order — Standard Razorpay order for Host Tournament / Scrim fees
router.post('/create-order', async (req, res) => {
  try {
    const auth = razorpayAuthHeader();
    const amountInr = Math.max(1, Number(req.body?.amount) || 10);
    if (!auth) {
      return res.status(200).json({ success: false, keyId: RAZORPAY_KEY_ID, order: null });
    }
    const orderResp = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: Math.round(amountInr * 100),
        currency: 'INR',
        receipt: req.body?.receipt || `lt_${Date.now()}`
      })
    });
    const order = await orderResp.json();
    return res.status(200).json({ success: orderResp.ok, keyId: RAZORPAY_KEY_ID, order: orderResp.ok ? order : null });
  } catch (err) {
    return res.status(200).json({ success: false, keyId: RAZORPAY_KEY_ID, order: null });
  }
});

export default router;
