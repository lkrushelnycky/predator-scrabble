// Saving and opening backup files.
//
// Inside a Claude artifact a page cannot start a download by itself; it
// asks the host through the "downloads" capability, and the person confirms.
// Opened as a plain web page, an ordinary download link works.

// What the host's refusals mean for the person (the codes are those of the
// downloads capability). Only the three that say "saving does not work in
// this view" lead to the copy-to-clipboard fallback; any other code, known
// or not, is a save that did not happen, with nothing copied.
const SAVE_OUTCOME = new Map([
  ['declined', 'declined'],
  ['rate_limited', 'busy'],
  ['unavailable', 'unavailable'],
  ['not_granted', 'unavailable'],
  ['host_unavailable', 'unavailable'],
]);

/**
 * Offer a text file to save. Resolves
 *   'saved'
 *   'declined'     the person said no to the prompt
 *   'busy'         a save prompt is already open, or there were too many
 *                  in a row: worth another try in a moment
 *   'unavailable'  this view cannot save files at all
 *   'refused'      the host would not save this file, for any other reason
 */
export async function saveTextFile(filename, text) {
  try {
    const claude = window.claude;
    if (claude && typeof claude.use === 'function') {
      const downloads = await claude.use('downloads');
      if (downloads) {
        try {
          await downloads.save({ filename, data: text });
          return 'saved';
        } catch (err) {
          return SAVE_OUTCOME.get(err && err.code) || 'refused';
        }
      }
      // Framed by Claude but without the capability: a plain link is inert.
      if (window.self !== window.top) return 'unavailable';
    }
  } catch {
    /* fall through to the plain link */
  }
  try {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    return 'saved';
  } catch {
    return 'unavailable';
  }
}

/** Read a chosen file as text. */
export function readTextFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

/** Copy text to the clipboard. Resolves true if it worked. */
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
