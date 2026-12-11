/** Tab-local recovery plus a bounded persistent copy for browser restarts. */
const owner = crypto.randomUUID();

export const draftRecovery = {
  getItem(key: string) {
    try {
      const tab = sessionStorage.getItem(key);
      if (tab) return tab;
      const persistent = localStorage.getItem(key);
      if (!persistent) return null;
      const value = JSON.parse(persistent);
      if (!value.savedAt || Date.now() - value.savedAt > 30 * 86400_000) { localStorage.removeItem(key); return null; }
      return persistent;
    } catch { return null; }
  },
  setItem(key: string, raw: string) {
    const value = JSON.stringify({ ...JSON.parse(raw), owner, savedAt: Date.now() });
    try { sessionStorage.setItem(key, value); } catch { /* Persistent storage may still work. */ }
    try { localStorage.setItem(key, value); } catch { /* Server drafts remain authoritative. */ }
  },
  removeItem(key: string) {
    try { sessionStorage.removeItem(key); } catch { /* Optional recovery. */ }
    try {
      const value = JSON.parse(localStorage.getItem(key) ?? "null");
      // Do not erase another tab's unsaved work when this tab saves.
      if (!value || value.owner === owner) localStorage.removeItem(key);
    } catch { /* Optional recovery. */ }
  },
};
