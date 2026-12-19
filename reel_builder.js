import { execFileSync } from 'child_process';
import fs from 'fs';
import { runGeminiVisionCheck } from './vision_qa.js';

export async function buildReelWithOutro({
  newsSegmentPath,
  previewFramePath,
  outroPath = 'outro.mp4',
  outputPath,
  headline,
  summary,
  apiKey
}) {
  if (!fs.existsSync(newsSegmentPath)) {
    throw new Error(`News video segment not found: ${newsSegmentPath}`);
  }
  if (!fs.existsSync(outroPath)) {
    throw new Error(`Outro template not found: ${outroPath}`);
  }

  // Optional Gemini Vision QA on the news frame (relevance + post bounds + distortion)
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

  // Concatenate news segment + outro.mp4 (1080x1920, 30fps, keeps /ig_audio flow intact)
  const args = [
    '-y',
    '-i', newsSegmentPath,
    '-i', outroPath,
    '-filter_complex',
    '[0:v]scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30[v0];' +
    '[1:v]scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30[v1];' +
    '[v0][v1]concat=n=2:v=1:a=0[outv]',
    '-map', '[outv]',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-an',
    outputPath
  ];

  execFileSync('ffmpeg', args, { stdio: 'inherit', timeout: 60000 });
  console.log(`[REEL READY WITH OUTRO] Saved to ${outputPath}`);
  return outputPath;
}
