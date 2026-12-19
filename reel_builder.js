import { execFileSync } from 'child_process';
import fs from 'fs';
import { runGeminiVisionCheck } from './vision_qa.js';

/**
 * Builds a final 1080x1920 Reel:
 * 1. Runs Gemini Vision QA on the news frame (relevance + post bounds + distortion/watermark).
 * 2. Joins newsSegmentPath + outroPath via FFmpeg.
 * 3. Mixes your required /ig_audio track (throws if missing — no silent fallback).
 */
export async function buildReelWithOutro({
  newsSegmentPath,
  previewFramePath,
  outroPath,
  audioPath,
  outputPath,
  headline,
  summary,
  apiKey
}) {
  if (!audioPath || !fs.existsSync(audioPath)) {
    throw new Error(`Required /ig_audio track not found: ${audioPath}`);
  }
  if (!outroPath || !fs.existsSync(outroPath)) {
    throw new Error(`Outro template not found: ${outroPath}`);
  }

  // Step 1: Run Gemini Vision Check on the news frame before assembling video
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

  // Step 2: Concatenate news segment + logo outro + /ig_audio
  const args = [
    '-y',
    '-i', newsSegmentPath,
    '-i', outroPath,
    '-i', audioPath,
    '-filter_complex',
    '[0:v]scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30[v0];' +
    '[1:v]scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30[v1];' +
    '[v0][v1]concat=n=2:v=1:a=0[outv]',
    '-map', '[outv]',
    '-map', '2:a',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-shortest',
    outputPath
  ];

  execFileSync('ffmpeg', args, { stdio: 'inherit' });
  console.log(`[REEL READY] Saved to ${outputPath}`);
  return outputPath;
}
