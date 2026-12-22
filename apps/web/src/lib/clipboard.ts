/**
 * Copy text to the clipboard from a click, whether or not the page is a secure context.
 *
 * `navigator.clipboard` exists only in a secure context — HTTPS or localhost. A deployment opened
 * on a LAN address (`http://192.168.…:3000`, the plain compose stack) is not one: there the object
 * is `undefined`, so a bare `navigator.clipboard.writeText(...)` throws before anything is copied
 * and the button looks broken (or reports a rejection that was never a permission decision).
 *
 * The first choice is still the Clipboard API — it is the one that works from any focus state and
 * with no selection side effects. When it is missing or refuses (an unfocused document, a browser
 * that gates writes), the old `execCommand('copy')` path runs: from the click handler's user
 * gesture it copies the selected text of a throwaway off-screen `<textarea>`, on HTTP as well.
 *
 * Returns false only when both paths failed, so the caller can tell the reader to select the text
 * by hand instead of claiming success.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the selection-based path: a refusal here is not the end of the options.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    // Off-screen rather than `display: none`: a hidden element cannot hold a selection.
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.left = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.focus();
    area.select();
    area.setSelectionRange(0, text.length);
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  } catch {
    return false;
  }
}
