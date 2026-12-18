async function send(message) {
  return await chrome.runtime.sendMessage(message);
}

async function refresh() {
  const status = await send({ type: "status" });
  const badge = document.getElementById("status");
  badge.textContent = status?.connected ? "Connected" : "Not connected";
  badge.classList.toggle("connected", Boolean(status?.connected));
  const title = document.getElementById("tab-title");
  const url = document.getElementById("tab-url");
  if (status?.controlledTab) {
    title.textContent = status.controlledTab.title || "Shared tab";
    url.textContent = status.controlledTab.url || "";
  } else {
    title.textContent = "No tab is shared with Nexon.";
    url.textContent = "";
  }
  document.getElementById("error").textContent = status?.connected ? "" : (status?.error || "");
}

document.getElementById("share").addEventListener("click", async () => {
  const result = await send({ type: "share" });
  if (!result?.ok) document.getElementById("error").textContent = result?.note || "Could not share this tab.";
  await refresh();
});

document.getElementById("stop").addEventListener("click", async () => {
  await send({ type: "stop" });
  await refresh();
});

document.getElementById("reconnect").addEventListener("click", async () => {
  const result = await send({ type: "reconnect" });
  if (!result?.ok) document.getElementById("error").textContent = result?.note || "Reconnect failed.";
  await refresh();
});

void refresh();
