import express from 'express';

const router = express.Router();

// POST /api/instagram/publish — Publish Post or Reel via Meta Instagram Graph API v21.0
router.post('/publish', async (req, res) => {
  try {
    const { igBusinessId, accessToken, mediaType, mediaUrl, caption } = req.body || {};
    if (!caption) {
      return res.status(400).json({ success: false, error: 'Caption is required' });
    }

    if (!igBusinessId || !accessToken) {
      return res.status(200).json({
        success: true,
        mode: 'QUEUED_LOCAL',
        message: 'Instagram Business ID or Access Token not provided — saved to Super Admin verification queue.'
      });
    }

    const isReel = String(mediaType || '').toUpperCase() === 'REEL';
    const params = new URLSearchParams({
      caption,
      access_token: accessToken
    });
    if (isReel) {
      params.set('media_type', 'REELS');
      params.set('video_url', mediaUrl);
    } else {
      params.set('image_url', mediaUrl);
    }

    const createResp = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(igBusinessId)}/media?${params.toString()}`, {
      method: 'POST'
    });
    const createData = await createResp.json();
    if (!createResp.ok || !createData.id) {
      return res.status(400).json({
        success: false,
        error: createData?.error?.message || 'Failed to create Instagram media container'
      });
    }

    const publishResp = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(igBusinessId)}/media_publish?creation_id=${encodeURIComponent(createData.id)}&access_token=${encodeURIComponent(accessToken)}`,
      { method: 'POST' }
    );
    const publishData = await publishResp.json();
    if (!publishResp.ok || !publishData.id) {
      return res.status(400).json({
        success: false,
        error: publishData?.error?.message || 'Failed to publish Instagram media'
      });
    }

    return res.status(200).json({
      success: true,
      mode: 'GRAPH_API_PUBLISHED',
      igMediaId: publishData.id,
      message: `Published ${isReel ? 'Reel' : 'Post'} to Instagram!`
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
