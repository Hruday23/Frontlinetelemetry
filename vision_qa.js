import fs from 'fs';

const VISION_CHECK_SCHEMA = {
  type: 'OBJECT',
  properties: {
    is_relevant_to_news: {
      type: 'BOOLEAN',
      description: 'True only if the image visually matches or accurately represents the news headline and summary.'
    },
    is_within_post_bounds: {
      type: 'BOOLEAN',
      description: 'True only if the main photo, headline text, borders, and footer fit cleanly inside the canvas without overflowing, clipping, or crossing the post edges.'
    },
    has_obvious_distortion_or_watermark: {
      type: 'BOOLEAN',
      description: 'True if the image looks stretched, heavily blurred, awkwardly cut off, or carries a giant third-party watermark.'
    },
    reason: {
      type: 'STRING',
      description: 'Short one-line explanation if any check fails.'
    }
  },
  required: [
    'is_relevant_to_news',
    'is_within_post_bounds',
    'has_obvious_distortion_or_watermark',
    'reason'
  ]
};

export async function runGeminiVisionCheck({ imagePath, headline, summary, apiKey }) {
  if (!fs.existsSync(imagePath)) {
    throw new Error(`Rendered image not found: ${imagePath}`);
  }

  const imageBase64 = fs.readFileSync(imagePath).toString('base64');
  const mimeType = imagePath.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';

  const prompt = `You are a strict QA reviewer for an Instagram news page (@frontlinetelemetry).
Inspect the attached rendered post image against this news story:
Headline: ${headline}
Summary: ${summary}

Check carefully:
1. is_relevant_to_news: Does the photo actually relate to this specific news story (not a generic unrelated stock photo, blank box, or wrong topic)?
2. is_within_post_bounds: Does the image stay cleanly inside the post frame/canvas without overflowing, crossing the edges, overlapping the text box/header/footer, or getting cut off?
3. has_obvious_distortion_or_watermark: Is the photo distorted, badly cropped, or stamped with a giant distracting watermark?

Return ONLY valid JSON matching the schema.`;

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              { text: prompt },
              {
                inlineData: {
                  mimeType,
                  data: imageBase64
                }
              }
            ]
          }
        ],
        generationConfig: {
          responseMimeType: 'application/json',
          responseSchema: VISION_CHECK_SCHEMA
        }
      })
    }
  );

  if (!res.ok) {
    throw new Error(`Gemini vision check HTTP ${res.status}: ${await res.text()}`);
  }

  const data = await res.json();
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    throw new Error('Empty response from Gemini Vision QA.');
  }

  const qa = JSON.parse(text);
  const passed =
    qa.is_relevant_to_news &&
    qa.is_within_post_bounds &&
    !qa.has_obvious_distortion_or_watermark;

  return { ...qa, passed };
}
