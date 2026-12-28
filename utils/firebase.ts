export const uploadImageToFirebase = async (base64Data: string, cardId: string): Promise<string> => {
  try {
    const response = await fetch('/api/images', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ base64: base64Data, cardId }),
    });
    const data = await response.json();
    if (!data.success) throw new Error(data.error);
    return data.downloadUrl;
  } catch (error) {
    console.error('Server-side image upload error:', error);
    throw error;
  }
};

/**
 * Uploads an image asset (base64 data URI or https URL) via the backend API and returns both imageId and downloadUrl.
 */
export const uploadImageAsset = async (
  base64OrUrl: string,
  cardId: string
): Promise<{ imageId: string; downloadUrl: string }> => {
  const isBase64 = base64OrUrl.startsWith('data:image');
  const body = isBase64 ? { base64: base64OrUrl, cardId } : { url: base64OrUrl, cardId };

  const response = await fetch('/api/images', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!data.success) throw new Error(data.error);
  return { imageId: data.imageId, downloadUrl: data.downloadUrl };
};
