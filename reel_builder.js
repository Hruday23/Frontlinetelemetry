import { execFileSync } from 'child_process';
import fs from 'fs';
import { runGeminiVisionCheck } from './vision_qa.js';

/**
 * Overlays the rendered news image/text card onto ReelTemplate.mp4
 * strictly from 0s to 4.8s so the Frontline Telemetry logo outro (4.8s–6.47s) stays clean.
 */
export async function buildReelWithTemplate({
  templatePath = 'ReelTemplate.mp4',
  newsOverlayPath,
  previewFramePath,
  outputPath,
  headline,
  summary,
  apiKey,
  overlayEndSeconds = 4.8
}) {
  if (!fs.existsSync(templatePath)) {
    throw new Error(`ReelTemplate.mp4 not found: ${templatePath}`);
  }
  if (!fs.existsSync(newsOverlayPath)) {
    throw new Error(`News overlay image not found: ${newsOverlayPath}`);
  }

  // Gemini Vision QA check on the news frame (relevance + post bounds + distortion)
  if (previewFramePath && apiKey && fs.existsSync(previewFramePath)) {
    const qa = await runGeminiVisionCheck({
      imagePath: previewFramePath,
      headline,
      summary,
      apiKey
    });
    if (!qa.passed) {
      throw new Error(`Vision QA FAILED: ${qa.reason}`);
    }
    console.log('[VISION QA PASSED] Image is relevant and fits cleanly within Reel bounds.');
  }

  const args = [
    '-y',
    '-i', templatePath,
    '-i', newsOverlayPath,
    '-filter_complex',
    `[0:v]scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30[base];` +
    `[1:v]scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black@0[ov];` +
    `[base][ov]overlay=0:0:enable='between(t,0,${overlayEndSeconds})'[outv]`,
    '-map', '[outv]',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-an',
    outputPath
  ];

  execFileSync('ffmpeg', args, { stdio: 'inherit', timeout: 60000 });
  console.log(`[REEL READY] Saved template-assembled Reel to ${outputPath}`);
  return outputPath;
}


