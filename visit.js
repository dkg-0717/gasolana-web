// Anonymous visit counter for the owner's panel (see privacidad.html): a random
// id kept in this browser, the day, and where the visit came from. No cookies,
// no third party. The key is the public one the app ships.
(() => {
  try {
    if (!/(^|\.)gasolana\.com\.mx$/.test(location.hostname)) return;
    if (navigator.webdriver || /bot|crawl|spider|preview|lighthouse/i.test(navigator.userAgent)) return;
    if (localStorage.getItem('gasolana-admin')) return; // the owner's own visits
    const id = localStorage.getItem('gasolana-visitor') || crypto.randomUUID();
    localStorage.setItem('gasolana-visitor', id);
    const q = new URLSearchParams(location.search);
    let source = q.get('utm_source') || '';
    if (!source && document.referrer) {
      const host = new URL(document.referrer).hostname.replace(/^www\./, '');
      if (!/gasolana\.com\.mx$/.test(host)) source = host;
    }
    const KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InN5aGx0Zm9rdXVhYnlweXl5dnpxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQzMTgxNzAsImV4cCI6MjA5OTg5NDE3MH0.usaSNGJYyx5bONlW9mgDy6LC3c2_zgJxeXb7gLBblJI';
    const log = (kind) => fetch('https://syhltfokuuabypyyyvzq.supabase.co/rest/v1/rpc/log_site_visit', {
      method: 'POST', keepalive: true,
      headers: { apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_visitor: id, p_kind: kind, p_source: source || 'directo' }),
    }).catch(() => {});
    log('view');
    // Carry the source into the store links, so each store counts the installs
    // per campaign (?utm_source=tiktok-hnc → App Store Connect "Campaigns" and
    // Play Console acquisition). Apple needs the provider token (pt) from App
    // Store Connect; until it is set the App Store link stays as it is.
    const PT = '';
    const ct = source.replace(/[^a-z0-9._-]/gi, '').slice(0, 40);
    document.querySelectorAll('a.store').forEach((a) => {
      const ios = a.href.includes('apple.com');
      if (ct && ios && PT) a.href = `https://apps.apple.com/app/apple-store/id6795410826?pt=${PT}&ct=${ct}&mt=8`;
      if (ct && !ios) a.href += '&referrer=' + encodeURIComponent(`utm_source=${ct}&utm_medium=web`);
      a.addEventListener('click', () => log(ios ? 'ios' : 'android'));
    });
  } catch {}
})();
