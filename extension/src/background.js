/* Service worker: keeps the toolbar badge in sync with captured response counts per tab. */

chrome.runtime.onMessage.addListener((message, sender) => {
  if (!message || message.type !== "avm:badge") return;
  const tabId = sender && sender.tab && sender.tab.id;
  if (typeof tabId !== "number") return;

  const count = Number(message.count) || 0;
  const text = count <= 0 ? "" : count > 99 ? "99+" : String(count);

  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  if (text) {
    chrome.action.setBadgeBackgroundColor({ tabId, color: "#2563eb" }).catch(() => {});
  }
});
