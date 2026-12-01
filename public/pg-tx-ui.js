/* PostgreSQL manual transactions across Runs.

   A Run that leaves a transaction open (a lone BEGIN, say) keeps it open on the
   server for the editor tab that ran it. This module sends the tab's txKey with
   every PostgreSQL Run, remembers which tabs have a transaction open, shows the
   amber TX badge and the "Transaction open" bar with Commit / Rollback, and
   releases everything when the page goes away.

   The server (pg-tx.js) is the source of truth: it also rolls transactions back
   on idle timeout, disconnect and errors, which is why the open set is polled.

   Uses globals from index.html: api, srvApi, srvType, getActiveTab, renderTabs,
   showToast, esc. */
(function () {
  'use strict';

  const POLL_MS = 15000;
  const open = new Map();            // '<side>:<tabId>' → { database, startedAt }
  let pollTimer = null;
  let polling = false;

  const pageId = (() => {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  })();

  const cleanSide = side => String(side).replace(/[^\w-]/g, '_');
  const mapKey = (side, tabId) => `${side}:${tabId}`;
  const keyFor = (side, tabId) => `${pageId}:${cleanSide(side)}:${tabId}`;
  const isOpen = (side, tabId) => open.has(mapKey(side, tabId));

  function injectStyle() {
    if (document.getElementById('pgTxStyle')) return;
    const style = document.createElement('style');
    style.id = 'pgTxStyle';
    style.textContent = `
      .tx-bar { display: none; align-items: center; gap: 8px; padding: 5px 10px; background: var(--yellow-dim);
        border-top: 1px solid var(--yellow); font-size: 12px; color: var(--yellow); flex-shrink: 0; }
      .tx-bar.visible { display: flex; }
      .tx-bar .tx-bar-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .tab-tx { font-size: 9px; font-weight: 700; letter-spacing: .04em; padding: 1px 4px; border-radius: 3px;
        color: var(--yellow); background: var(--yellow-dim); border: 1px solid var(--yellow); }
    `;
    document.head.appendChild(style);
  }

  function age(startedAt) {
    const minutes = Math.floor((Date.now() - startedAt) / 60000);
    return minutes < 1 ? '<1 min' : `${minutes} min`;
  }

  function startPolling() {
    if (pollTimer || !open.size) return;
    pollTimer = setInterval(poll, POLL_MS);
  }

  function stopPollingIfIdle() {
    if (open.size || !pollTimer) return;
    clearInterval(pollTimer);
    pollTimer = null;
  }

  function refresh(side) {
    if (typeof renderTabs === 'function') renderTabs(side);
    startPolling();
    stopPollingIfIdle();
  }

  function setOpen(side, tabId, tx) {
    open.set(mapKey(side, tabId), { database: tx.database, startedAt: tx.startedAt || Date.now() });
  }

  function clear(side, tabId) {
    return open.delete(mapKey(side, tabId));
  }

  function requestExtras(side, tabId) {
    if (tabId == null || typeof srvType !== 'function' || srvType(side) !== 'pg') return {};
    return { txKey: keyFor(side, tabId), expectTx: isOpen(side, tabId) };
  }

  function applyResult(side, tabId, tx) {
    if (!tx || tabId == null) return;
    const was = isOpen(side, tabId);
    if (tx.open) {
      setOpen(side, tabId, tx);
    } else {
      clear(side, tabId);
      if (tx.reason === 'error') {
        showToast('Transaction rolled back after an error', 'error', true);
      } else if (was && tx.reason) {
        showToast(`Transaction ended (${tx.reason}) — changes rolled back`, 'error', true);
      }
    }
    if (was !== !!tx.open || tx.open) refresh(side);
  }

  function applyError(side, tabId, err) {
    if (tabId == null || !err) return;
    if (err.status === 409 && /was rolled back/i.test(err.message || '')) {
      if (clear(side, tabId)) refresh(side);
    }
  }

  function tabBadge(side, tabId) {
    return isOpen(side, tabId)
      ? '<span class="tab-tx" title="Open transaction — not committed">TX</span>'
      : '';
  }

  function ensureBar(side) {
    let bar = document.getElementById(`${side}TxBar`);
    if (bar) return bar;
    const anchor = document.getElementById(`${side}PasteValuesBanner`);
    if (!anchor || !anchor.parentNode) return null;
    injectStyle();
    bar = document.createElement('div');
    bar.id = `${side}TxBar`;
    bar.className = 'tx-bar';
    bar.setAttribute('role', 'status');
    bar.innerHTML = '<span class="tx-bar-text"></span>'
      + '<button type="button" class="btn btn-primary btn-sm" data-tx="commit">' + Ico.svg('check') + 'Commit</button>'
      + '<button type="button" class="btn btn-danger btn-sm" data-tx="rollback">' + Ico.svg('rotate-ccw') + 'Rollback</button>';
    bar.addEventListener('click', event => {
      const button = event.target.closest('button[data-tx]');
      if (button) end(side, button.dataset.tx);
    });
    anchor.parentNode.insertBefore(bar, anchor);
    return bar;
  }

  function renderBar(side) {
    const tab = typeof getActiveTab === 'function' ? getActiveTab(side) : null;
    const info = tab ? open.get(mapKey(side, tab.id)) : null;
    const bar = info ? ensureBar(side) : document.getElementById(`${side}TxBar`);
    if (!bar) return;
    bar.classList.toggle('visible', !!info);
    if (!info) return;
    bar.querySelector('.tx-bar-text').textContent =
      `Transaction open · ${info.database} · ${age(info.startedAt)}`;
    bar.querySelectorAll('button').forEach(b => { b.disabled = false; });
  }

  async function end(side, action, tabId) {
    const id = tabId != null ? tabId : (getActiveTab(side) || {}).id;
    if (id == null || !isOpen(side, id)) return false;
    const bar = document.getElementById(`${side}TxBar`);
    if (bar) bar.querySelectorAll('button').forEach(b => { b.disabled = true; });
    try {
      const r = await api(srvApi(side) + '/tx', 'POST', { txKey: keyFor(side, id), action });
      if (r && r.ok === false) {
        // The server has released the transaction even though COMMIT failed.
        clear(side, id);
        showToast(`${action === 'commit' ? 'Commit' : 'Rollback'} failed: ${r.error} — transaction rolled back`, 'error', true);
        refresh(side);
        return false;
      }
      clear(side, id);
      showToast(action === 'commit' ? 'Committed' : 'Rolled back', 'success');
      refresh(side);
      return true;
    } catch (e) {
      if (e.status === 404) {
        clear(side, id);
        showToast('The transaction was already closed on the server', 'info');
        refresh(side);
        return true;
      }
      showToast(e.message, 'error', true);
      if (bar) bar.querySelectorAll('button').forEach(b => { b.disabled = false; });
      return false;
    }
  }

  async function confirmCloseTab(side, tabId) {
    const info = open.get(mapKey(side, tabId));
    if (!info) return true;
    if (!confirm(`This tab has an open transaction on ${info.database}.\n\nRoll it back and close the tab?`)) return false;
    await end(side, 'rollback', tabId);
    return !isOpen(side, tabId);
  }

  async function poll() {
    if (polling || !open.size) return;
    polling = true;
    try {
      const data = await api(`/api/tx?pageId=${pageId}`);
      const live = new Set((data.transactions || []).map(t => t.txKey));
      const touched = new Set();
      for (const [key, info] of [...open]) {
        const sep = key.indexOf(':');
        const side = key.slice(0, sep);
        const tabId = key.slice(sep + 1);
        if (live.has(keyFor(side, tabId))) continue;
        open.delete(key);
        touched.add(side);
        showToast(`Transaction on ${info.database} ended on the server — changes rolled back`, 'error', true);
      }
      touched.forEach(refresh);
      // Keep the age in the bar fresh.
      new Set([...open.keys()].map(k => k.slice(0, k.indexOf(':')))).forEach(side => renderBar(side));
    } catch {
      // Transient failure: keep the current state and try again next tick.
    } finally {
      polling = false;
      stopPollingIfIdle();
    }
  }

  window.addEventListener('pagehide', () => {
    if (!open.size) return;
    try {
      fetch('/api/tx/release', {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pageId }),
      });
    } catch {}
  });

  window.PgTx = { pageId, keyFor, isOpen, requestExtras, applyResult, applyError, tabBadge, renderBar, end, confirmCloseTab };
})();
