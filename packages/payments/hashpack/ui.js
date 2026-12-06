const el = (id) => document.getElementById(id);
let state;
async function request(path, data) {
  const r = await fetch(
    path,
    data
      ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }
      : {},
  );
  const v = await r.json();
  if (!r.ok) throw Error(v.error);
  return v;
}
function render(s) {
  state = s;
  el('wallet').textContent =
    s.account +
    ' · ' +
    (s.paired ? 'HashPack connected' : s.pairing ? 'Awaiting HashPack connection' : 'Wallet disconnected');
  if (s.paired) {
    el('pending').hidden = true;
    el('uri').value = '';
  }
  el('connect').disabled = s.paired || s.pairing;
  el('review').disabled = s.busy;
  el('sign').disabled = !s.paired || !s.review?.canSign || s.claimed || s.busy;
  el('receipt').hidden = !s.claimed;
  const r = s.review;
  if (r) {
    el('meta').textContent =
      r.model +
      ' · block ' +
      r.block +
      ' · ' +
      r.checked +
      ' · USDC ' +
      (r.usdcAssociated ? 'associated' : 'association required');
    el('choice').textContent = r.choice.choice;
    el('why').textContent = r.choice.reason;
    el('options').replaceChildren();
    for (const o of r.options) {
      const tr = document.createElement('tr');
      for (const v of [o.venue, o.amount_HBAR, o.protected_USDC, o.estimated_network_fee_HBAR, o.status]) {
        const td = document.createElement('td');
        td.textContent = v ?? '—';
        tr.append(td);
      }
      el('options').append(tr);
    }
    el('terms').textContent = r.terms ? JSON.stringify(r.terms, null, 2) : '';
  }
  const deadline = s.status.prepared?.deadline_unix_s;
  el('stage').textContent =
    s.status.stage === 'wallet' && deadline
      ? 'Waiting for HashPack · ' + Math.max(0, deadline - Math.floor(Date.now() / 1000)) + 's remaining'
      : s.status.stage;
  el('execution').textContent = Object.keys(s.status).length > 1 ? JSON.stringify(s.status, null, 2) : '';
}
async function refresh() {
  render(await request('/state'));
}
async function run(fn) {
  el('notice').textContent = '';
  try {
    await fn();
  } catch (e) {
    el('notice').textContent = e.message;
  } finally {
    await refresh();
  }
}
el('connect').onclick = () =>
  run(async () => {
    const v = await request('/pair', { projectId: el('project').value.trim() });
    if (v.uri) {
      el('uri').value = v.uri;
      el('pending').hidden = false;
    }
  });
el('copy').onclick = () => run(() => navigator.clipboard.writeText(el('uri').value));
el('review').onclick = () => run(() => request('/review', {}));
el('sign').onclick = () => run(() => request('/execute', { digest: state.review.digest }));
el('receipt').onclick = () => run(() => request('/receipt', {}));
refresh();
setInterval(() => refresh().catch(() => {}), 1500);
