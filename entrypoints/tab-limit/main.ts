import { openOrFocusSavedPage } from '../../libs/saved-pages/save-tabs';
import './style.css';

const params = new URLSearchParams(window.location.search);
const sourceWindowId = Number(params.get('windowId'));
const tabCount = Number(params.get('count'));
const countElement = document.querySelector('#tab-count');
const openButton = document.querySelector<HTMLButtonElement>('#open-bok');
const laterButton = document.querySelector<HTMLButtonElement>('#later');
const errorElement = document.querySelector<HTMLElement>('#error');

if (countElement && Number.isSafeInteger(tabCount) && tabCount >= 30) {
  countElement.textContent = String(tabCount);
}

laterButton?.addEventListener('click', () => window.close());
openButton?.addEventListener('click', async () => {
  openButton.disabled = true;
  if (errorElement) errorElement.hidden = true;
  try {
    const preferredWindowId = Number.isSafeInteger(sourceWindowId) && sourceWindowId >= 0
      ? sourceWindowId
      : undefined;
    await openOrFocusSavedPage(preferredWindowId, { stayInPreferredWindow: true });
    window.close();
  } catch {
    openButton.disabled = false;
    if (errorElement) errorElement.hidden = false;
  }
});

openButton?.focus();
