
/**
 * Vercel Serverless Function
 * Securely proxies call recordings from Genesys Cloud UAE to the frontend.
 */
export default async function handler(req, res) {
  const { id, token: queryToken } = req.query; // Conversation ID and optional token
  const token = process.env.GENESYS_ACCESS_TOKEN || queryToken;
  const region = 'mec1.pure.cloud'; // UAE Region

  // 1. Validate environment
  if (!token || token === 'undefined' || token.trim() === '') {
    return res.status(500).json({ 
      error: 'Backend Configuration Error', 
      message: 'No Genesys access token provided. Please log in again.' 
    });
  }

  if (!id) {
    return res.status(400).json({ error: 'Bad Request', message: 'Conversation ID is required.' });
  }

  try {
    // 2. Fetch recording metadata
    const listUrl = `https://api.${region}/api/v2/conversations/${id}/recordings`;
    const listRes = await fetch(listUrl, {
      headers: { 
        'Authorization': `Bearer ${token}`, 
        'Accept': 'application/json' 
      }
    });

    if (!listRes.ok) {
      const status = listRes.status;
      const errText = await listRes.text();
      let msg = "Failed to list recordings.";
      try { 
        const errJson = JSON.parse(errText);
        msg = errJson.message || msg;
      } catch(e) {}
      
      return res.status(status).json({ error: 'Genesys API Error', message: msg });
    }

    const recordings = await listRes.json();
    if (!recordings || (Array.isArray(recordings) && recordings.length === 0)) {
      return res.status(404).json({ error: 'Not Found', message: 'Recording is still being processed by Genesys. Please wait 1-2 minutes after the call ends.' });
    }

    // 3. Find playable recording (Prefer audio and non-deleted)
    const recs = Array.isArray(recordings) ? recordings : [recordings];
    const recording = recs.find(r => r.fileState !== 'DELETED' && r.media === 'AUDIO') || recs[0];
    
    if (!recording || recording.fileState === 'DELETED') {
      return res.status(410).json({ error: 'Gone', message: 'The recording has been deleted from Genesys storage.' });
    }

    // 4. Request signed MP3 URL
    const mediaUrl = `https://api.${region}/api/v2/conversations/${id}/recordings/${recording.id}?format=MP3`;
    const mediaRes = await fetch(mediaUrl, {
      headers: { 
        'Authorization': `Bearer ${token}`, 
        'Accept': 'application/json' 
      }
    });

    // Handle 202 Accepted (Processing)
    if (mediaRes.status === 202) {
      return res.status(202).json({ error: 'Processing', message: 'Genesys is preparing the audio file. Please try again in 5-10 seconds.' });
    }

    if (!mediaRes.ok) {
      const errText = await mediaRes.text();
      return res.status(mediaRes.status).json({ error: 'Media Request Failed', message: 'Could not generate playback URI.' });
    }

    const mediaData = await mediaRes.json();
    
    // Defensive check for URI location (Genesys API versions vary)
    const finalMediaUri = mediaData.mediaUri || 
                          (mediaData.mediaUris && mediaData.mediaUris.web ? mediaData.mediaUris.web.uri : null) ||
                          (mediaData.mediaUris && mediaData.mediaUris.mp3 ? mediaData.mediaUris.mp3.uri : null);

    if (!finalMediaUri || finalMediaUri.trim() === '') {
      return res.status(404).json({ error: 'Not Found', message: 'Genesys confirmed the recording exists but did not provide a download link yet.' });
    }

    // 5. Stream the audio bytes
    const audioRes = await fetch(finalMediaUri);
    if (!audioRes.ok) {
      return res.status(audioRes.status).json({ error: 'Stream Error', message: 'Cloud storage rejected the request.' });
    }

    const contentType = audioRes.headers.get('content-type') || 'audio/mpeg';
    const contentLength = audioRes.headers.get('content-length');

    res.setHeader('Content-Type', contentType);
    if (contentLength) res.setHeader('Content-Length', contentLength);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Access-Control-Allow-Origin', '*');

    const arrayBuffer = await audioRes.arrayBuffer();
    return res.status(200).send(Buffer.from(arrayBuffer));

  } catch (err) {
    console.error('Recording Proxy Crash:', err);
    return res.status(500).json({ 
      error: 'Internal Server Error', 
      message: err.message || 'An unexpected error occurred in the recording proxy.' 
    });
  }
}
