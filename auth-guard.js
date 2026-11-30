// Owner pages (index, proposals, clients) load this first. The pages hold
// no data themselves -- every api/ call checks the sign-in cookie
// (lib/auth.js) -- so this only gets a signed-out visitor to the sign-in
// page quickly instead of showing them a page full of errors.
(function () {
  function toLogin() {
    const next = location.pathname + location.search;
    location.replace('/login.html?next=' + encodeURIComponent(next));
  }

  fetch('/api/public-config?action=me', { cache: 'no-store' })
    .then((r) => r.json())
    .then((body) => { if (!body || body.role !== 'owner') toLogin(); })
    .catch(() => {});

  // Signed out mid-session (cookie expired, password changed): any api/
  // call answering 401 sends them to sign in again.
  const realFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const res = await realFetch(input, init);
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (res.status === 401 && /^\/api\//.test(url)) toLogin();
    return res;
  };

  window.fbSignOut = async function () {
    await realFetch('/api/public-config?action=logout', { method: 'POST' }).catch(() => {});
    location.replace('/login.html');
  };
})();
