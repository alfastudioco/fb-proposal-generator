// Receipt photos for job costs, shared by costs.html (staff) and
// proposals.html (owner). Photos are shrunk in the browser to a ~1600px
// JPEG before upload so a 12 MP phone photo goes up in a second or two;
// PDFs go up as-is. Files land in the private "receipts" bucket through a
// one-time signed upload URL (api/proposals.js ?resource=receipt-upload).
window.fbpgReceipts = (function () {
  const MAX_PHOTO_SIDE = 1600;
  const MAX_PDF_BYTES = 10 * 1024 * 1024;

  async function shrinkPhoto(file) {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_PHOTO_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    if (bitmap.close) bitmap.close();
    return new Promise((resolve, reject) => canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Could not read that photo'))), 'image/jpeg', 0.8,
    ));
  }

  // File from an <input type="file"> -> { blob, type, name, previewUrl }.
  async function prepare(file) {
    if (file.type === 'application/pdf') {
      if (file.size > MAX_PDF_BYTES) throw new Error('That PDF is over 10 MB');
      return { blob: file, type: 'application/pdf', name: file.name, previewUrl: null };
    }
    let blob;
    try {
      blob = await shrinkPhoto(file);
    } catch {
      throw new Error('Could not read that photo -- try a JPG or PNG');
    }
    return { blob, type: 'image/jpeg', name: file.name, previewUrl: URL.createObjectURL(blob) };
  }

  async function readJson(res, fallbackMessage) {
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.details || body.error || fallbackMessage);
    return body;
  }

  // Uploads a prepared receipt; resolves to its storage path.
  async function upload(prepared) {
    const [config, slot] = await Promise.all([
      fetch('/api/public-config').then((r) => readJson(r, 'Could not start the upload')),
      fetch('/api/proposals?resource=receipt-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mimeType: prepared.type }),
      }).then((r) => readJson(r, 'Could not start the upload')),
    ]);
    const put = await fetch(slot.signedUrl, {
      method: 'PUT',
      headers: {
        apikey: config.supabaseAnonKey,
        Authorization: `Bearer ${config.supabaseAnonKey}`,
        'Content-Type': prepared.type,
      },
      body: prepared.blob,
    });
    if (!put.ok) throw new Error('Could not upload the receipt');
    return slot.path;
  }

  function release(prepared) {
    if (prepared && prepared.previewUrl) URL.revokeObjectURL(prepared.previewUrl);
  }

  return { prepare, upload, release };
})();
