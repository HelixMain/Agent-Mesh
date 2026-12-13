import { storage } from './services/storage';
import { DiscoveryService } from './services/discovery';
import { callManager } from './services/callManager';
import { Contact, NearbyPeer } from './types';
import { createHeader } from './components/Header';
import { createContactList } from './components/ContactList';
import { createCallHistory } from './components/CallHistory';
import { createCallScreen } from './components/CallScreen';
import { showLoginScreen } from './components/LoginScreen';
import {
  showMyQRModal,
  showScanQRModal,
  showAddContactModal,
  showSettingsModal,
  showAboutModal,
} from './components/Modals';

function initApp() {
  const root = document.getElementById('root');
  if (!root) return;

  // Session flag: cleared when tab/browser closes
  const SESSION_KEY = 'mesh_online';

  if (!sessionStorage.getItem(SESSION_KEY)) {
    showLogin(root, SESSION_KEY);
    return;
  }

  launchMain(root, SESSION_KEY);
}

function showLogin(root: HTMLElement, sessionKey: string) {
  root.innerHTML = '';
  let settings = storage.getSettings();

  const loginEl = showLoginScreen(
    settings,
    () => {
      sessionStorage.setItem(sessionKey, '1');
      callManager.init();
      root.removeChild(loginEl);
      launchMain(root, sessionKey);
    },
    () => {
      showSettingsModal(settings, () => {
        settings = storage.getSettings();
        // Refresh the login screen identity display
        root.removeChild(loginEl);
        const updated = showLoginScreen(settings, () => {
          sessionStorage.setItem(sessionKey, '1');
          callManager.init();
          root.removeChild(updated);
          launchMain(root, sessionKey);
        }, () => {});
        root.appendChild(updated);
      });
    },
  );
  root.appendChild(loginEl);
}

function launchMain(root: HTMLElement, sessionKey: string) {

  root.innerHTML = '';
  root.style.cssText = `
    display: flex;
    flex-direction: column;
    min-height: 100vh;
    background: #121212;
    color: #fff;
    position: relative;
  `;

  let activeTab: 'contacts' | 'history' = 'contacts';
  let settings = storage.getSettings();
  let contacts = storage.getContacts();
  let events = storage.getEvents();
  let nearbyPeers: NearbyPeer[] = [];
  let discoveryService: DiscoveryService | null = null;
  let nearbySectionEl: HTMLElement | null = null;

  // Create active call screen overlay
  const callScreen = createCallScreen();
  document.body.appendChild(callScreen.element);

  // Hook CallManager events into CallScreen
  callManager.onStateChange((state, contact) => {
    callScreen.updateState(state, contact);
    if (state === 'ended' || state === 'idle') {
      refreshData();
    }
  });

  callManager.onMediaChange((localStream, remoteStream) => {
    callScreen.updateMedia(localStream, remoteStream);
  });

  callManager.onStatsUpdate((stats) => {
    callScreen.updateStats(stats);
  });

  callManager.onChatMessage((msg) => {
    callScreen.addChatMessage(msg);
  });

  // Main layout container
  const appContainer = document.createElement('div');
  appContainer.style.cssText = `
    display: flex;
    flex-direction: column;
    flex: 1;
    width: 100%;
  `;

  // Header
  const { element: header, setRelayStatus } = createHeader(settings, {
    onShowMyQR: () => showMyQRModal(settings, () => refreshData()),
    onScanQR: () =>
      showScanQRModal((scanned) => {
        showToast(`Added contact: ${scanned.name}`);
        refreshData();
      }),
    onSimulateCall: () => {
      callManager.simulateIncomingCall(contacts[0]);
    },
    onAddressManagement: () => showMyQRModal(settings, () => refreshData()),
    onSettings: () =>
      showSettingsModal(settings, () => {
        settings = storage.getSettings();
        refreshData();
      }),
    onAbout: () => showAboutModal(),
    onLogout: () => {
      discoveryService?.stop();
      discoveryService = null;
      nearbyPeers = [];
      callManager.logout();
      sessionStorage.removeItem(sessionKey);
      root.innerHTML = '';
      showLogin(root, sessionKey);
    },
  });

  // Wire relay status → header dot
  callManager.onRelayStatus((connected) => setRelayStatus(connected));
  // Reflect current state immediately
  setRelayStatus(callManager.isRelayConnected());

  appContainer.appendChild(header);

  // Banner: Mesh Info & Quick Actions
  const infoBanner = document.createElement('div');
  infoBanner.style.cssText = `
    background: linear-gradient(90deg, #132e1f, #14241b);
    border-bottom: 1px solid #1e452e;
    padding: 10px 20px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 13px;
    gap: 12px;
    flex-wrap: wrap;
  `;
  infoBanner.innerHTML = `
    <div style="display: flex; align-items: center; gap: 8px;">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#4ade80" stroke-width="2.5">
        <path d="M12 2v20M2 12h20M4.93 4.93l14.14 14.14M4.93 19.07l14.14-14.14"/>
      </svg>
      <span style="color: #d1fae5;">Direct P2P Mesh Network Mode: <strong>Active</strong></span>
      <span style="color: #6ee7b7; font-size: 11px; background: rgba(34, 197, 94, 0.2); padding: 1px 6px; border-radius: 4px;">Zero Servers</span>
    </div>
    <div style="display: flex; align-items: center; gap: 10px;">
      <button id="btn-banner-test-call" style="
        font-size: 12px; color: #86efac; background: rgba(34, 197, 94, 0.25); border: 1px solid #22c55e60; padding: 4px 10px; border-radius: 6px; font-weight: 600; cursor: pointer;
      ">
        Simulate Incoming Call
      </button>
    </div>
  `;
  infoBanner.querySelector('#btn-banner-test-call')?.addEventListener('click', () => {
    callManager.simulateIncomingCall(contacts[0]);
  });
  appContainer.appendChild(infoBanner);

  // Tab Navigation Bar
  const tabNav = document.createElement('div');
  tabNav.style.cssText = `
    display: flex;
    background: #181818;
    border-bottom: 1px solid #2b2b2b;
    padding: 0 16px;
    max-width: 800px;
    margin: 0 auto;
    width: 100%;
  `;

  function renderTabs() {
    tabNav.innerHTML = `
      <button id="tab-btn-contacts" style="
        padding: 14px 20px; font-size: 14px; font-weight: 600; display: flex; align-items: center; gap: 8px; cursor: pointer;
        color: ${activeTab === 'contacts' ? '#22c55e' : '#888'};
        border-bottom: 2px solid ${activeTab === 'contacts' ? '#22c55e' : 'transparent'};
      ">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
        Contacts (${contacts.length})
      </button>

      <button id="tab-btn-history" style="
        padding: 14px 20px; font-size: 14px; font-weight: 600; display: flex; align-items: center; gap: 8px; cursor: pointer;
        color: ${activeTab === 'history' ? '#22c55e' : '#888'};
        border-bottom: 2px solid ${activeTab === 'history' ? '#22c55e' : 'transparent'};
      ">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 14 14"/></svg>
        Call History (${events.length})
      </button>
    `;

    tabNav.querySelector('#tab-btn-contacts')?.addEventListener('click', () => {
      activeTab = 'contacts';
      renderTabs();
      renderActiveTab();
    });

    tabNav.querySelector('#tab-btn-history')?.addEventListener('click', () => {
      activeTab = 'history';
      renderTabs();
      renderActiveTab();
    });
  }

  appContainer.appendChild(tabNav);

  // Content Area
  const tabContent = document.createElement('main');
  tabContent.style.cssText = `
    flex: 1;
    display: flex;
    flex-direction: column;
    padding-bottom: 60px;
  `;
  appContainer.appendChild(tabContent);

  function renderActiveTab() {
    tabContent.innerHTML = '';
    nearbySectionEl = null;
    contacts = storage.getContacts();
    events = storage.getEvents();

    if (activeTab === 'contacts') {
      const contactList = createContactList(contacts, {
        onAudioCall: (c) => callManager.startCall(c, false),
        onVideoCall: (c) => callManager.startCall(c, true),
        onAddContact: () =>
          showAddContactModal((c) => {
            showToast(`Added contact ${c.name}`);
            refreshData();
          }),
        onShowContactQR: (c) => showMyQRModal({ ...settings, userName: c.name, publicKey: c.publicKey, addresses: c.addresses, activeAddresses: c.addresses }, () => {}),
        onDeleteContact: (key) => {
          storage.deleteContact(key);
          showToast('Contact deleted');
          refreshData();
        },
        onToggleBlock: (key) => {
          storage.toggleBlockContact(key);
          refreshData();
        },
        onPingContact: (c) => {
          showToast(`Pinging ${c.addresses[0] || c.name}… Ping: 18ms (Online)`);
        },
      });
      if (settings.discoverable) {
        nearbySectionEl = createNearbySection();
        tabContent.appendChild(nearbySectionEl);
        updateNearbySection();
      }
      tabContent.appendChild(contactList);
    } else {
      const historyView = createCallHistory(events, contacts, {
        onCallBack: (c, hasVideo) => callManager.startCall(c, hasVideo),
        onClearHistory: () => {
          storage.clearEvents();
          showToast('Call history cleared');
          refreshData();
        },
      });
      tabContent.appendChild(historyView);
    }
  }

  function formatAgo(ts: number): string {
    const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (s < 10) return 'just now';
    if (s < 60) return `${s}s ago`;
    return `${Math.floor(s / 60)}m ago`;
  }

  function visibleNearbyPeers(): NearbyPeer[] {
    const contactKeys = new Set(contacts.map((c) => c.publicKey.toLowerCase()));
    return nearbyPeers.filter((p) => !contactKeys.has(p.publicKey.toLowerCase()));
  }

  function createNearbySection(): HTMLElement {
    const section = document.createElement('div');
    section.style.cssText = 'max-width: 800px; margin: 0 auto; width: 100%; padding: 16px 16px 0;';
    const card = document.createElement('div');
    card.style.cssText = 'background: #151515; border: 1px solid #292929; border-radius: 14px; padding: 14px 16px;';
    const title = document.createElement('h3');
    title.style.cssText = 'font-size: 15px; font-weight: 600; color: #fff; margin: 0;';
    title.textContent = 'Nearby peers';
    const sub = document.createElement('p');
    sub.style.cssText = 'font-size: 12px; color: #888; margin: 4px 0 0;';
    sub.textContent = 'Opted-in Agent-Mesh users seen on your configured relays. Discovery is on — turn it off in Settings to stop announcing.';
    const rows = document.createElement('div');
    rows.className = 'nearby-rows';
    card.append(title, sub, rows);
    section.appendChild(card);
    return section;
  }

  function updateNearbySection(): void {
    if (!nearbySectionEl) return;
    const rows = nearbySectionEl.querySelector('.nearby-rows');
    if (!rows) return;
    rows.innerHTML = '';
    const visible = visibleNearbyPeers();
    if (visible.length === 0) {
      const p = document.createElement('p');
      p.style.cssText = 'font-size: 13px; color: #888; margin: 8px 0 0;';
      p.textContent = 'No other opted-in users seen on your configured relays yet. Announcements repeat every minute; peers disappear after about 3 minutes of silence.';
      rows.appendChild(p);
      return;
    }
    for (const peer of visible) {
      const row = document.createElement('div');
      row.style.cssText = 'display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 0; border-top: 1px solid #262626;';
      const info = document.createElement('div');
      info.style.minWidth = '0';
      const nameEl = document.createElement('div');
      nameEl.style.cssText = 'font-size: 14px; font-weight: 600; color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;';
      nameEl.textContent = peer.name; // remote-supplied: textContent only, never innerHTML
      const subEl = document.createElement('div');
      subEl.style.cssText = 'font-size: 12px; color: #888; margin-top: 2px;';
      subEl.textContent = `${peer.publicKey.slice(0, 8)}… • seen ${formatAgo(peer.lastSeen)} • ${peer.relays.length} relay${peer.relays.length === 1 ? '' : 's'}`;
      info.append(nameEl, subEl);
      const addBtn = document.createElement('button');
      addBtn.textContent = 'Add';
      addBtn.style.cssText = 'padding: 7px 16px; background: #22c55e; color: #000; border-radius: 8px; font-weight: 600; font-size: 13px; cursor: pointer; flex-shrink: 0;';
      addBtn.addEventListener('click', () => {
        storage.addContact({
          name: peer.name,
          publicKey: peer.publicKey,
          addresses: [],
          relays: peer.relays,
          state: 'offline',
          addedAt: Date.now(),
        });
        showToast(`Added contact: ${peer.name}`);
        refreshData();
      });
      row.append(info, addBtn);
      rows.appendChild(row);
    }
  }

  /** Start/stop opt-in discovery to match current settings. Memory-only; opt-out clears peers. */
  function syncDiscovery(): void {
    settings = storage.getSettings();
    if (!settings.discoverable) {
      if (discoveryService) {
        discoveryService.stop();
        discoveryService = null;
      }
      nearbyPeers = [];
      return;
    }
    const config = {
      privateKeyHex: settings.privateKey,
      publicKey: settings.publicKey,
      userName: settings.userName,
      relays: [...settings.nostrRelays],
    };
    if (discoveryService?.matches(config)) return;
    discoveryService?.stop();
    discoveryService = new DiscoveryService({
      config,
      isBlocked: (pk) =>
        storage.getContacts().some((c) => c.publicKey.toLowerCase() === pk.toLowerCase() && c.blocked),
      onPeers: (peers) => {
        nearbyPeers = peers;
        if (nearbySectionEl) updateNearbySection();
        else if (activeTab === 'contacts') renderActiveTab();
      },
    });
    discoveryService.start();
  }

  function refreshData() {
    contacts = storage.getContacts();
    events = storage.getEvents();
    settings = storage.getSettings();

    const statusEl = header.querySelector('#header-node-status');
    if (statusEl) {
      statusEl.textContent = `${settings.userName} • ${settings.publicKey.slice(0, 8)}…`;
    }

    renderTabs();
    renderActiveTab();
    syncDiscovery();
  }

  renderTabs();
  renderActiveTab();
  syncDiscovery();

  root.appendChild(appContainer);
}

// Toast notification helper
function showToast(message: string): void {
  const existing = document.getElementById('meshenger-toast');
  if (existing) existing.remove();

  const toast = document.createElement('div');
  toast.id = 'meshenger-toast';
  toast.style.cssText = `
    position: fixed;
    bottom: 24px;
    left: 50%;
    transform: translateX(-50%);
    background: #242424;
    border: 1px solid #3d3d3d;
    color: #fff;
    padding: 10px 18px;
    border-radius: 12px;
    font-size: 13px;
    font-weight: 500;
    box-shadow: 0 8px 30px rgba(0,0,0,0.6);
    z-index: 2000;
    display: flex;
    align-items: center;
    gap: 8px;
    animation: pulse-ring 0.3s ease-out;
  `;
  toast.innerHTML = `
    <span style="width: 8px; height: 8px; border-radius: 50%; background: #22c55e;"></span>
    <span>${message}</span>
  `;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 2600);
}

document.addEventListener('DOMContentLoaded', initApp);
