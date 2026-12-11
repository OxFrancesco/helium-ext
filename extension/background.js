const HOST_NAME = "com.helium_ext.host";
const KEEPALIVE_ALARM = "helium-ext-keepalive";
const BACKOFF_MS = [500, 1000, 2000, 5000, 15000];
const VALID_COLORS = new Set([
  "grey",
  "blue",
  "red",
  "yellow",
  "green",
  "pink",
  "purple",
  "cyan",
  "orange",
]);
const BATCH_SIZE = 5;

let port = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let profileTokenPromise = null;

function getProfileToken() {
  if (!profileTokenPromise) {
    profileTokenPromise = (async () => {
      const stored = await chrome.storage.local.get("profileToken");
      if (typeof stored.profileToken === "string" && stored.profileToken.length > 0) {
        return stored.profileToken;
      }
      const token = crypto.randomUUID();
      await chrome.storage.local.set({ profileToken: token });
      return token;
    })();
  }
  return profileTokenPromise;
}

function serializeExtension(ext) {
  return {
    id: ext.id,
    name: ext.name,
    shortName: ext.shortName || ext.name,
    description: ext.description || "",
    version: ext.version || "",
    enabled: Boolean(ext.enabled),
    mayDisable: Boolean(ext.mayDisable),
    type: ext.type || "extension",
    installType: ext.installType || "normal",
    isSelf: ext.id === chrome.runtime.id,
  };
}

function serializeTab(tab) {
  return {
    id: tab.id,
    url: tab.url || tab.pendingUrl || "",
    title: tab.title || "",
    active: Boolean(tab.active),
    discarded: Boolean(tab.discarded),
    index: tab.index,
  };
}

async function serializeGroup(group) {
  const tabs = await chrome.tabs.query({ groupId: group.id });
  tabs.sort((a, b) => a.index - b.index);
  return {
    id: group.id,
    windowId: group.windowId,
    title: group.title || "",
    color: group.color || "grey",
    collapsed: Boolean(group.collapsed),
    tabs: tabs.map(serializeTab),
  };
}

function normalizeUrlForCompare(raw) {
  return String(raw || "").trim().replace(/\/+$/, "");
}

function assertValidColor(color) {
  if (color === undefined || color === null || color === "") return undefined;
  const c = String(color).toLowerCase();
  if (!VALID_COLORS.has(c)) {
    throw new Error(
      `Invalid group color "${color}". Allowed: ${Array.from(VALID_COLORS).join(", ")}`,
    );
  }
  return c;
}

async function resolveTargetWindowId(requestedWindowId) {
  if (typeof requestedWindowId === "number") {
    return requestedWindowId;
  }
  try {
    const focused = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    if (focused && typeof focused.id === "number") return focused.id;
  } catch {
    // Fall through
  }
  const all = await chrome.windows.getAll({ windowTypes: ["normal"] });
  if (all.length > 0 && typeof all[0].id === "number") {
    return all[0].id;
  }
  const created = await chrome.windows.create({ focused: false });
  return created.id;
}

async function findGroup(params) {
  if (typeof params?.groupId === "number") {
    try {
      return await chrome.tabGroups.get(params.groupId);
    } catch {
      return null;
    }
  }
  if (typeof params?.title === "string" && params.title.trim()) {
    const q = params.title.trim().toLowerCase();
    const groups = await chrome.tabGroups.query({});
    const exact = groups.filter((g) => (g.title || "").trim().toLowerCase() === q);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) {
      const ids = exact.map((g) => g.id).join(", ");
      throw new Error(
        `Multiple tab groups named "${params.title}" (IDs: ${ids}). Pass a numeric group ID instead.`,
      );
    }
    return null;
  }
  throw new Error("Missing group title or ID");
}

function waitTabCommitted(tabId, timeoutMs = 4500) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (committed) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      resolve(committed);
    };

    const isCommitted = (tab) =>
      Boolean(tab && typeof tab.url === "string" && tab.url.length > 0 && tab.url !== "about:blank");

    const onUpdated = (id, _info, tab) => {
      if (id === tabId && isCommitted(tab)) {
        finish(true);
      }
    };

    const onRemoved = (id) => {
      if (id === tabId) finish(false);
    };

    const timer = setTimeout(() => finish(false), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (isCommitted(tab)) finish(true);
      })
      .catch(() => finish(false));
  });
}

async function createAndGroupTabs(options) {
  const { urls, windowId, existingGroupId, title, color, collapsed, discard } = options;
  let groupId = existingGroupId;
  let added = 0;
  let discarded = 0;

  const targetUrls = urls.length > 0 ? urls : ["chrome://newtab/"];
  const chunkSize = discard ? BATCH_SIZE : Math.max(BATCH_SIZE, targetUrls.length);

  for (let i = 0; i < targetUrls.length; i += chunkSize) {
    const batch = targetUrls.slice(i, i + chunkSize);
    const createdTabs = [];
    for (const url of batch) {
      const tab = await chrome.tabs.create({
        windowId,
        url,
        active: false,
      });
      if (typeof tab.id === "number") {
        createdTabs.push(tab);
      }
    }

    const tabIds = createdTabs.map((t) => t.id);
    if (tabIds.length === 0) continue;

    if (typeof groupId === "number") {
      await chrome.tabs.group({ tabIds, groupId });
    } else {
      groupId = await chrome.tabs.group({
        tabIds,
        createProperties: { windowId },
      });
      const updateProps = {};
      if (typeof title === "string") updateProps.title = title;
      if (color) updateProps.color = color;
      if (Object.keys(updateProps).length > 0) {
        await chrome.tabGroups.update(groupId, updateProps);
      }
    }

    added += tabIds.length;

    if (discard) {
      const commits = await Promise.all(
        tabIds.map(async (tid) => ({ tid, ok: await waitTabCommitted(tid) })),
      );
      for (const item of commits) {
        if (!item.ok) continue;
        try {
          const d = await chrome.tabs.discard(item.tid);
          if (d && d.discarded) discarded += 1;
        } catch {
          // Tab might have become active or closed; skip silently
        }
      }
    }
  }

  if (typeof groupId === "number") {
    const finalUpdate = {};
    if (existingGroupId !== undefined && color) finalUpdate.color = color;
    if (typeof collapsed === "boolean") finalUpdate.collapsed = collapsed;
    if (Object.keys(finalUpdate).length > 0) {
      await chrome.tabGroups.update(groupId, finalUpdate);
    }
  }

  const groupObj = await chrome.tabGroups.get(groupId);
  return {
    group: await serializeGroup(groupObj),
    added: urls.length > 0 ? added : 0,
    discarded,
  };
}

async function handleRequest(msg) {
  const { id, action, params } = msg || {};
  if (!id || !action) return;

  try {
    if (action === "ping") {
      const profileToken = await getProfileToken();
      postSafe({
        type: "response",
        id,
        ok: true,
        data: { selfId: chrome.runtime.id, profileToken },
      });
      return;
    }

    if (action === "list") {
      const all = await chrome.management.getAll();
      const extensions = all
        .filter((e) => e.type === "extension")
        .map(serializeExtension);
      postSafe({ type: "response", id, ok: true, data: extensions });
      return;
    }

    if (action === "setEnabled") {
      const targetId = params?.id;
      const enabled = Boolean(params?.enabled);
      if (typeof targetId !== "string" || !targetId) {
        throw new Error("Missing extension id");
      }
      if (targetId === chrome.runtime.id && !enabled && !params?.force) {
        throw new Error("Refusing to disable Helium Ext Bridge (pass --force to override)");
      }
      await chrome.management.setEnabled(targetId, enabled);
      const updated = await chrome.management.get(targetId);
      postSafe({ type: "response", id, ok: true, data: serializeExtension(updated) });
      return;
    }

    if (action === "toggle") {
      const targetId = params?.id;
      if (typeof targetId !== "string" || !targetId) {
        throw new Error("Missing extension id");
      }
      const current = await chrome.management.get(targetId);
      const nextEnabled = !current.enabled;
      if (targetId === chrome.runtime.id && !nextEnabled && !params?.force) {
        throw new Error("Refusing to disable Helium Ext Bridge (pass --force to override)");
      }
      await chrome.management.setEnabled(targetId, nextEnabled);
      const updated = await chrome.management.get(targetId);
      postSafe({ type: "response", id, ok: true, data: serializeExtension(updated) });
      return;
    }

    if (action === "groups.list") {
      const groups = await chrome.tabGroups.query({});
      const serialized = await Promise.all(groups.map(serializeGroup));
      postSafe({ type: "response", id, ok: true, data: serialized });
      return;
    }

    if (action === "groups.create") {
      const title = typeof params?.title === "string" ? params.title.trim() : "";
      if (!title) {
        throw new Error("Missing group title");
      }
      const color = assertValidColor(params?.color);
      const collapsed = typeof params?.collapsed === "boolean" ? params.collapsed : undefined;
      const discard = Boolean(params?.discard);
      const rawUrls = Array.isArray(params?.urls) ? params.urls.filter((u) => typeof u === "string" && u.trim()) : [];
      const seen = new Set();
      const deduped = [];
      let skipped = 0;
      for (const u of rawUrls) {
        const key = normalizeUrlForCompare(u);
        if (!params?.allowDuplicates && seen.has(key)) {
          skipped += 1;
          continue;
        }
        seen.add(key);
        deduped.push(u.trim());
      }

      const windowId = await resolveTargetWindowId(params?.windowId);
      const result = await createAndGroupTabs({
        urls: deduped,
        windowId,
        title,
        color,
        collapsed,
        discard,
      });
      postSafe({
        type: "response",
        id,
        ok: true,
        data: { ...result, created: true, skipped },
      });
      return;
    }

    if (action === "groups.add") {
      const rawUrls = Array.isArray(params?.urls) ? params.urls.filter((u) => typeof u === "string" && u.trim()) : [];
      if (rawUrls.length === 0) {
        throw new Error("Provide at least one URL to add");
      }
      const color = assertValidColor(params?.color);
      const collapsed = typeof params?.collapsed === "boolean" ? params.collapsed : undefined;
      const discard = Boolean(params?.discard);

      const existing = await findGroup(params);
      if (!existing) {
        if (params?.createIfMissing && typeof params?.title === "string" && params.title.trim()) {
          const seen = new Set();
          const deduped = [];
          let skipped = 0;
          for (const u of rawUrls) {
            const key = normalizeUrlForCompare(u);
            if (!params?.allowDuplicates && seen.has(key)) {
              skipped += 1;
              continue;
            }
            seen.add(key);
            deduped.push(u.trim());
          }
          const windowId = await resolveTargetWindowId(params?.windowId);
          const result = await createAndGroupTabs({
            urls: deduped,
            windowId,
            title: params.title.trim(),
            color,
            collapsed,
            discard,
          });
          postSafe({
            type: "response",
            id,
            ok: true,
            data: { ...result, created: true, skipped },
          });
          return;
        }
        const label = params?.title ?? params?.groupId;
        throw new Error(`Tab group "${label}" not found`);
      }

      const existingTabs = await chrome.tabs.query({ groupId: existing.id });
      const seen = new Set(existingTabs.map((t) => normalizeUrlForCompare(t.url || t.pendingUrl)));
      const toAdd = [];
      let skipped = 0;
      for (const u of rawUrls) {
        const key = normalizeUrlForCompare(u);
        if (!params?.allowDuplicates && seen.has(key)) {
          skipped += 1;
          continue;
        }
        seen.add(key);
        toAdd.push(u.trim());
      }

      if (toAdd.length === 0) {
        const updateProps = {};
        if (color) updateProps.color = color;
        if (typeof collapsed === "boolean") updateProps.collapsed = collapsed;
        if (Object.keys(updateProps).length > 0) {
          await chrome.tabGroups.update(existing.id, updateProps);
        }
        const refreshed = await chrome.tabGroups.get(existing.id);
        postSafe({
          type: "response",
          id,
          ok: true,
          data: {
            group: await serializeGroup(refreshed),
            created: false,
            added: 0,
            skipped,
            discarded: 0,
          },
        });
        return;
      }

      const result = await createAndGroupTabs({
        urls: toAdd,
        windowId: existing.windowId,
        existingGroupId: existing.id,
        color,
        collapsed,
        discard,
      });
      postSafe({
        type: "response",
        id,
        ok: true,
        data: { ...result, created: false, skipped },
      });
      return;
    }

    if (action === "groups.update") {
      const existing = await findGroup(params);
      if (!existing) {
        const label = params?.title ?? params?.groupId;
        throw new Error(`Tab group "${label}" not found`);
      }
      const updateProps = {};
      if (typeof params?.newTitle === "string") updateProps.title = params.newTitle.trim();
      const color = assertValidColor(params?.color);
      if (color) updateProps.color = color;
      if (typeof params?.collapsed === "boolean") updateProps.collapsed = params.collapsed;
      const updated = await chrome.tabGroups.update(existing.id, updateProps);
      postSafe({
        type: "response",
        id,
        ok: true,
        data: await serializeGroup(updated),
      });
      return;
    }

    if (action === "groups.remove") {
      const existing = await findGroup(params);
      if (!existing) {
        const label = params?.title ?? params?.groupId;
        throw new Error(`Tab group "${label}" not found`);
      }
      const tabs = await chrome.tabs.query({ groupId: existing.id });
      const tabIds = tabs.map((t) => t.id).filter((tid) => typeof tid === "number");
      if (tabIds.length > 0) {
        if (params?.closeTabs) {
          await chrome.tabs.remove(tabIds);
        } else {
          await chrome.tabs.ungroup(tabIds);
        }
      }
      postSafe({
        type: "response",
        id,
        ok: true,
        data: {
          groupId: existing.id,
          title: existing.title || "",
          tabCount: tabIds.length,
          closed: Boolean(params?.closeTabs),
        },
      });
      return;
    }

    throw new Error(`Unknown action: ${action}`);
  } catch (err) {
    postSafe({
      type: "response",
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function postSafe(payload) {
  if (!port) return;
  try {
    port.postMessage(payload);
  } catch {
    port = null;
    scheduleReconnect();
  }
}

function scheduleReconnect() {
  if (reconnectTimer !== null) return;
  const delay = BACKOFF_MS[Math.min(reconnectAttempt, BACKOFF_MS.length - 1)];
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

async function sendHello() {
  try {
    const [profileToken, all] = await Promise.all([
      getProfileToken(),
      chrome.management.getAll(),
    ]);
    const extensions = all
      .filter((e) => e.type === "extension")
      .map(serializeExtension);
    postSafe({
      type: "hello",
      selfId: chrome.runtime.id,
      profileToken,
      extensions,
    });
  } catch {
    // Ignore transient startup errors; next request will retry
  }
}

function connect() {
  if (port) return;
  try {
    const nextPort = chrome.runtime.connectNative(HOST_NAME);
    port = nextPort;
    reconnectAttempt = 0;

    nextPort.onMessage.addListener((msg) => {
      handleRequest(msg);
    });

    nextPort.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (port === nextPort) {
        port = null;
      }
      scheduleReconnect();
    });

    void sendHello();
  } catch {
    port = null;
    scheduleReconnect();
  }
}

chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    connect();
  }
});

chrome.runtime.onStartup.addListener(() => {
  connect();
});

chrome.runtime.onInstalled.addListener(() => {
  connect();
});

connect();
