'use strict';

const task = document.body.dataset.task;
const destinationKey = 'texlyre.account.return';

if (task === 'editor-start') {
  const link = document.querySelector('#editor-signin');
  if (link) {
    try {
      sessionStorage.setItem(destinationKey, link.dataset.return + location.hash);
    } catch {
      // The editor can still open at its home page if storage is unavailable.
    }
    location.replace(link.href);
  }
}

if (task === 'editor-complete') {
  let destination = '/texlyre/';
  try {
    const saved = new URL(sessionStorage.getItem(destinationKey) || destination, location.origin);
    sessionStorage.removeItem(destinationKey);
    if (saved.origin === location.origin && (saved.pathname === '/texlyre' || saved.pathname.startsWith('/texlyre/'))) {
      destination = saved.pathname + saved.search + saved.hash;
    }
  } catch {
    // Open the editor home page if storage or the saved location is unavailable.
  }
  location.replace(destination);
}

if (task === 'forward') document.querySelector('form[data-forward]')?.requestSubmit();

if (task === 'link') {
  const form = document.querySelector('form[data-link]');
  const token = location.hash.slice(1);
  if (/^[A-Za-z0-9_-]{43}$/.test(token)) {
    form.elements.token.value = token;
    history.replaceState(null, '', location.pathname);
  } else {
    form.replaceChildren(document.createTextNode('Open the complete link supplied by your administrator.'));
  }
}

document.querySelector('#copy-link')?.addEventListener('click', async () => {
  const input = document.querySelector('#one-time-link');
  const feedback = document.querySelector('#copy-feedback');
  try {
    await navigator.clipboard.writeText(input.value);
    feedback.textContent = 'Copied.';
  } catch {
    input.select();
    feedback.textContent = 'Select Copy to copy the link.';
  }
});
