const publishButton = document.getElementById('publish');
const openLink = document.getElementById('open');
const statusMessage = document.getElementById('status');

publishButton.addEventListener('click', async () => {
  if (publishButton.getAttribute('aria-disabled') === 'true') return;
  publishButton.setAttribute('aria-disabled', 'true');
  openLink.hidden = true;
  openLink.removeAttribute('href');
  statusMessage.textContent = 'Preparing your upload…';
  try {
    const response = await fetch('/pulsevault/reservations', {
      method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
    });
    if (!response.ok) {
      statusMessage.textContent = response.status === 429
        ? 'The request limit for this connection has been reached. Try again later.'
        : 'This Vault could not prepare an upload. Try again.';
      return;
    }
    const reservation = await response.json();
    const link = new URL(reservation.upload);
    const universal = link.origin === 'https://mieweb.github.io' && link.pathname === '/pulse/open';
    const parameters = universal ? new URLSearchParams(link.hash.slice(1)) : link.searchParams;
    if ((!universal && link.protocol !== 'pulsecam:') ||
        parameters.get('server') !== location.origin + '/pulsevault' ||
        parameters.get('artifactId') !== reservation.artifactId) {
      throw new Error('Invalid pairing link');
    }
    openLink.href = link.href;
    openLink.hidden = false;
    statusMessage.textContent = 'Your upload is ready. Open Pulse on this phone to choose a draft.';
    openLink.focus();
  } catch {
    statusMessage.textContent = 'Could not reach this Vault. Try again.';
  } finally {
    publishButton.removeAttribute('aria-disabled');
  }
});
