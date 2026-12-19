/* Watch Party client */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const els = {
    landing: $("landing"),
    room: $("room"),
    nameInput: $("nameInput"),
    roomInput: $("roomInput"),
    createBtn: $("createBtn"),
    joinBtn: $("joinBtn"),
    landingError: $("landingError"),
    lanHint: $("lanHint"),
    roomCode: $("roomCode"),
    roomCodeText: $("roomCodeText"),
    peopleCount: $("peopleCount"),
    peopleBtn: $("peopleBtn"),
    inviteBtn: $("inviteBtn"),
    videoArea: $("videoArea"),
    sourceBar: $("sourceBar"),
    sourceInput: $("sourceInput"),
    loadBtn: $("loadBtn"),
    uploadBtn: $("uploadBtn"),
    fileInput: $("fileInput"),
    uploadStatus: $("uploadStatus"),
    nowPlaying: $("nowPlaying"),
    controlHint: $("controlHint"),
    tabBtns: document.querySelectorAll(".tab-btn"),
    tabChat: $("tab-chat"),
    tabPeople: $("tab-people"),
    chatMessages: $("chatMessages"),
    chatForm: $("chatForm"),
    chatInput: $("chatInput"),
    peopleList: $("peopleList"),
    tabPeopleCount: $("tabPeopleCount"),
    hostOnlyToggle: $("hostOnlyToggle"),
    hostNote: $("hostNote"),
    reactionsBar: $("reactionsBar"),
    reactionLayer: $("reactionLayer"),
    toast: $("toast"),
  };

  /* ------------------------------ state ------------------------------ */
  let uid = null;
  let roomId = null;
  let myName = "";
  let isHost = false;
  let hostOnly = false;
  let currentVideo = null;
  let users = [];
  const chatSeen = new Set();

  let es = null;
  let sseTimer = null;
  let leaving = false;

  // Polling fallback (used when SSE events are buffered or fail)
  let pollActive = false;
  let pollTimer = null;
  let pollFails = 0;
  let lastSeq = -1;

  let playerType = null; // "html5" | "yt"
  let playerReady = false;
  let html5 = null;
  let ytPlayer = null;
  let ytApiPromise = null;
  let loadToken = 0;
  let pendingSync = null;
  let applyingRemote = false;
  let suppressTimer = null;
  let lastYtTime = null;
  let lastYtWall = 0;
  let watcherStarted = false;
  let tickerStarted = false;

  /* ---------------------------- utilities ---------------------------- */
  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c]));

  function showError(msg) {
    els.landingError.textContent = msg;
    els.landingError.classList.remove("hidden");
  }
  function clearError() {
    els.landingError.classList.add("hidden");
  }

  let toastTimer = null;
  function toast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove("show"), 2200);
  }

  async function postJSON(path, body) {
    try {
      const res = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return await res.json().catch(() => ({}));
    } catch (e) {
      return { ok: false, network: true };
    }
  }

  function hashHue(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) % 360;
    return h;
  }

  /* ----------------------------- landing ----------------------------- */
  async function loadInfo() {
    try {
      const res = await fetch("/api/info");
      const info = await res.json();
      if (info && info.lan) {
        const url = `http://${info.lan}:${info.port}`;
        els.lanHint.innerHTML = `On the same Wi-Fi? Others can open <b>${esc(
          url
        )}</b> and join with the room code.`;
      }
    } catch (e) {}
  }

  function initLanding() {
    const params = new URLSearchParams(location.search);
    const pre = params.get("room");
    if (pre) els.roomInput.value = pre.toUpperCase();
    loadInfo();

    els.nameInput.value = localStorage.getItem("wp_name") || "";
    els.nameInput.focus();

    els.createBtn.addEventListener("click", () => {
      clearError();
      const name = els.nameInput.value.trim();
      if (!name) {
        showError("Please enter your name first.");
        els.nameInput.focus();
        return;
      }
      startJoin(name, "");
    });

    els.joinBtn.addEventListener("click", () => {
      clearError();
      const name = els.nameInput.value.trim();
      if (!name) {
        showError("Please enter your name first.");
        els.nameInput.focus();
        return;
      }
      const code = els.roomInput.value.trim().toUpperCase();
      if (!code) {
        showError('Enter a room code to join, or click "Create New Room".');
        els.roomInput.focus();
        return;
      }
      startJoin(name, code);
    });

    els.nameInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") els.createBtn.click();
    });
    els.roomInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") els.joinBtn.click();
    });
  }

  async function startJoin(name, code) {
    myName = name;
    localStorage.setItem("wp_name", name);
    els.createBtn.disabled = true;
    els.joinBtn.disabled = true;
    const res = await postJSON("/api/join", { name, room: code });
    els.createBtn.disabled = false;
    els.joinBtn.disabled = false;
    if (!res || !res.ok) {
      showError("Could not join. Is the server running?");
      return;
    }
    uid = res.uid;
    roomId = res.roomId;
    showRoom();
    openEvents();
  }

  function showRoom() {
    els.landing.classList.add("hidden");
    els.room.classList.remove("hidden");
    els.roomCodeText.textContent = roomId || "······";
  }

  /* ---------------------------- event stream ---------------------------- */
  const EVENT_NAMES = [
    "state",
    "users",
    "video-update",
    "source-changed",
    "chat",
    "reaction",
    "host-only",
    "new-host",
    "system",
  ];

  function handleEvent(name, data, ageMs) {
    switch (name) {
      case "state":
        applyState(data);
        break;
      case "users":
        renderUsers(data);
        break;
      case "video-update":
        // The player already applied our own action locally. Applying the
        // echoed event would re-seek/re-suppress and could swallow a quick
        // follow-up action (e.g. pause right after a seek).
        if (data && data.byUid && data.byUid === uid) break;
        onVideoUpdate(data, ageMs || 0);
        break;
      case "source-changed":
        currentVideo = data;
        loadVideo(data);
        updateNowPlaying();
        break;
      case "chat":
        renderChat(data);
        break;
      case "reaction":
        floatReaction(data.emoji, data.name);
        break;
      case "host-only":
        hostOnly = data;
        updateHostUI();
        toast(hostOnly ? "Host-only controls enabled" : "Everyone can control now");
        break;
      case "new-host":
        isHost = data.hostId === uid;
        updateHostUI();
        if (isHost) toast("You are now the host 👑");
        break;
      case "system":
        renderSystem(data.text);
        break;
    }
  }

  function openEvents() {
    connectEvents();
  }

  function closeEvents() {
    if (sseTimer) {
      clearTimeout(sseTimer);
      sseTimer = null;
    }
    if (es) {
      try {
        es.close();
      } catch (e) {}
      es = null;
    }
  }

  function connectEvents() {
    closeEvents();
    const url = `/api/events?room=${encodeURIComponent(
      roomId
    )}&uid=${encodeURIComponent(uid)}`;
    es = new EventSource(url);

    let gotData = false;
    const markGot = () => {
      gotData = true;
      if (sseTimer) {
        clearTimeout(sseTimer);
        sseTimer = null;
      }
    };
    EVENT_NAMES.forEach((name) => {
      es.addEventListener(name, (e) => {
        markGot();
        try {
          handleEvent(name, JSON.parse(e.data));
        } catch (err) {}
      });
    });

    es.onerror = () => {
      if (leaving || pollActive) return;
      closeEvents();
      startPolling();
    };

    // Some proxies buffer text/event-stream forever. If the initial state
    // does not arrive quickly, fall back to polling (works through anything).
    sseTimer = setTimeout(() => {
      sseTimer = null;
      if (!gotData && !leaving && !pollActive) {
        closeEvents();
        startPolling();
      }
    }, 1800);
  }

  /* -------------------------- polling fallback -------------------------- */
  function startPolling() {
    if (pollActive) return;
    pollActive = true;
    lastSeq = -1;
    pollFails = 0;
    clearTimeout(pollTimer);
    pollLoop();
  }

  async function pollLoop() {
    if (!pollActive || leaving) return;
    let delay = 350;
    try {
      const res = await fetch(
        `/api/poll?room=${encodeURIComponent(roomId)}&uid=${encodeURIComponent(
          uid
        )}&since=${lastSeq}`
      );
      if (res.status === 404) {
        await rejoinPolling();
        delay = 250;
      } else if (res.ok) {
        const data = await res.json();
        if (data && data.ok) {
          pollFails = 0;
          if (data.state) applyState(data.state);
          const serverNow = typeof data.now === "number" ? data.now : null;
          (data.events || []).forEach((entry) => {
            try {
              const emittedAt = entry[3];
              const ageMs =
                serverNow !== null && typeof emittedAt === "number"
                  ? Math.max(0, (serverNow - emittedAt) * 1000)
                  : 0;
              handleEvent(entry[1], entry[2], ageMs);
            } catch (e) {}
          });
          if (typeof data.since === "number") lastSeq = data.since;
        }
      } else {
        pollFails += 1;
      }
    } catch (e) {
      pollFails += 1;
    }
    if (pollFails > 1) delay = 1200;
    if (pollActive && !leaving) {
      pollTimer = setTimeout(pollLoop, delay);
    }
  }

  async function rejoinPolling() {
    const res = await postJSON("/api/join", { name: myName, room: roomId, uid });
    if (res && res.ok) {
      uid = res.uid;
      lastSeq = -1;
      pollFails = 0;
    } else {
      pollFails += 1;
    }
  }

  /* ------------------------------ state ------------------------------ */
  function applyState(state) {
    if (!state) return;
    if (state.roomId) roomId = state.roomId;
    if (state.uid) uid = state.uid;
    isHost = !!state.isHost;
    hostOnly = !!state.hostOnly;
    els.roomCodeText.textContent = roomId;
    updateHostUI();

    renderUsers(state.users || []);

    els.chatMessages.innerHTML = "";
    chatSeen.clear();
    (state.chat || []).forEach(renderChat);

    if (state.video) {
      const same =
        currentVideo &&
        currentVideo.type === state.video.type &&
        currentVideo.src === state.video.src;
      currentVideo = state.video;
      if (!same) loadVideo(state.video);
    } else {
      currentVideo = null;
      showEmpty();
    }
    updateNowPlaying();

    if (state.sync) {
      applySync({
        time: state.sync.time,
        playing: state.sync.playing,
        at: Date.now(),
        adjust: true,
      });
    }
  }

  function updateHostUI() {
    els.hostOnlyToggle.checked = hostOnly;
    els.hostOnlyToggle.disabled = !isHost;
    const locked = hostOnly && !isHost;
    els.sourceBar.classList.toggle("disabled", locked);
    els.sourceInput.disabled = locked;
    els.loadBtn.disabled = locked;
    els.uploadBtn.style.pointerEvents = locked ? "none" : "";
    els.uploadBtn.style.opacity = locked ? "0.5" : "";
    els.controlHint.textContent = locked ? "🔒 Only the host can control playback" : "";
    els.hostNote.textContent = isHost
      ? "You are the host — you can change this setting."
      : hostOnly
      ? "Ask the host to change this setting."
      : "Only the host can change this setting.";
  }

  function updateNowPlaying() {
    if (!currentVideo) {
      els.nowPlaying.textContent = "";
      return;
    }
    els.nowPlaying.textContent = "▶ " + (currentVideo.title || currentVideo.src);
  }

  /* ------------------------------ players ------------------------------ */
  function destroyPlayer() {
    if (ytPlayer) {
      try {
        ytPlayer.destroy();
      } catch (e) {}
      ytPlayer = null;
    }
    if (html5) {
      try {
        html5.pause();
        html5.removeAttribute("src");
        html5.load();
      } catch (e) {}
      html5 = null;
    }
  }

  function showEmpty() {
    loadToken += 1;
    destroyPlayer();
    playerType = null;
    playerReady = false;
    pendingSync = null;
    els.videoArea.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">🎬</div>
        <h2>Nothing playing yet</h2>
        <p>Paste a YouTube link or direct video URL below, or upload a file to get started.</p>
      </div>`;
  }

  function loadYouTubeAPI() {
    if (window.YT && window.YT.Player) return Promise.resolve();
    if (ytApiPromise) return ytApiPromise;
    ytApiPromise = new Promise((resolve) => {
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        if (prev) prev();
        resolve();
      };
      const tag = document.createElement("script");
      tag.src = "https://www.youtube.com/iframe_api";
      document.head.appendChild(tag);
    });
    return ytApiPromise;
  }

  function loadVideo(video) {
    if (!video) {
      showEmpty();
      return;
    }
    loadToken += 1;
    const token = loadToken;
    destroyPlayer();
    playerType = null;
    playerReady = false;
    pendingSync = null;
    lastYtTime = null;

    if (video.type === "youtube") {
      playerType = "yt";
      els.videoArea.innerHTML = '<div id="ytPlayer"></div>';
      loadYouTubeAPI()
        .then(() => {
          if (token !== loadToken) return;
          ytPlayer = new YT.Player("ytPlayer", {
            videoId: video.src,
            width: "100%",
            height: "100%",
            playerVars: {
              autoplay: 0,
              rel: 0,
              modestbranding: 1,
              playsinline: 1,
              enablejsapi: 1,
              origin: location.origin,
            },
            events: {
              onReady: () => {
                if (token !== loadToken) return;
                playerReady = true;
                lastYtTime = null;
                applyPendingSync();
              },
              onStateChange: (e) => {
                if (token !== loadToken) return;
                handleYtState(e);
              },
            },
          });
        })
        .catch(() => {});
    } else {
      playerType = "html5";
      els.videoArea.innerHTML = "";
      html5 = document.createElement("video");
      html5.controls = true;
      html5.playsInline = true;
      html5.preload = "auto";
      html5.src = video.src;
      els.videoArea.appendChild(html5);

      suppress(900);
      html5.addEventListener("loadedmetadata", () => {
        if (token !== loadToken) return;
        playerReady = true;
        applyPendingSync();
      });
      html5.addEventListener("play", () => {
        if (token !== loadToken) return;
        if (!applyingRemote && canControl()) sendControl("play", html5.currentTime);
      });
      html5.addEventListener("pause", () => {
        if (token !== loadToken) return;
        if (!applyingRemote && canControl()) sendControl("pause", html5.currentTime);
      });
      html5.addEventListener("seeked", () => {
        if (token !== loadToken) return;
        if (!applyingRemote && canControl()) sendControl("seek", html5.currentTime);
      });
      html5.addEventListener("ended", () => {
        if (token !== loadToken) return;
        if (!applyingRemote && canControl()) sendControl("pause", html5.duration || 0);
      });
    }
  }

  function canControl() {
    return !hostOnly || isHost;
  }

  function suppress(ms) {
    applyingRemote = true;
    clearTimeout(suppressTimer);
    suppressTimer = setTimeout(() => {
      applyingRemote = false;
      lastYtTime = null;
    }, ms);
  }

  function applySync(sync) {
    if (!sync) return;
    if (!playerReady) {
      pendingSync = sync;
      return;
    }
    let t = sync.time;
    if (
      typeof t === "number" &&
      sync.playing === true &&
      sync.adjust
    ) {
      t += (Date.now() - (sync.at || Date.now())) / 1000;
    }
    suppress(700);
    if (playerType === "html5" && html5) {
      if (typeof t === "number") {
        try {
          html5.currentTime = Math.max(0, t);
        } catch (e) {}
      }
      if (sync.playing === true) html5.play().catch(() => {});
      else if (sync.playing === false) html5.pause();
    } else if (playerType === "yt" && ytPlayer && ytPlayer.seekTo) {
      if (typeof t === "number") ytPlayer.seekTo(Math.max(0, t), true);
      if (sync.playing === true) ytPlayer.playVideo();
      else if (sync.playing === false) ytPlayer.pauseVideo();
    }
    lastYtTime = null;
  }

  function applyPendingSync() {
    if (playerReady && pendingSync) {
      const s = pendingSync;
      pendingSync = null;
      if (s.adjust && s.playing === true && typeof s.time === "number") {
        s.time += (Date.now() - (s.at || Date.now())) / 1000;
        s.at = Date.now();
      }
      applySync(s);
    }
  }

  function handleYtState(e) {
    if (!ytPlayer) return;
    if (applyingRemote || !canControl()) return;
    const t = ytPlayer.getCurrentTime() || 0;
    if (e.data === window.YT.PlayerState.PLAYING) sendControl("play", t);
    else if (e.data === window.YT.PlayerState.PAUSED) sendControl("pause", t);
  }

  function onVideoUpdate(msg, ageMs) {
    const lag = typeof ageMs === "number" ? ageMs : 0;
    const time = typeof msg.time === "number" ? msg.time : null;
    if (msg.action === "play") {
      applySync({
        time,
        playing: true,
        at: Date.now() - lag,
        adjust: true,
      });
    } else if (msg.action === "pause") {
      applySync({ time, playing: false, at: Date.now(), adjust: false });
    } else if (msg.action === "seek") {
      applySync({
        time,
        playing: !!msg.playing,
        at: Date.now(),
        adjust: false,
      });
    }
  }

  async function sendControl(action, time) {
    if (!canControl() || !uid) return;
    await postJSON("/api/control", { uid, action, time });
  }

  /* --------------------------- YT seek watcher --------------------------- */
  function startYtWatcher() {
    if (watcherStarted) return;
    watcherStarted = true;
    setInterval(() => {
      if (playerType !== "yt" || !ytPlayer || !playerReady || !canControl()) return;
      const now = performance.now();
      let t = 0;
      try {
        t = ytPlayer.getCurrentTime() || 0;
      } catch (e) {
        return;
      }
      const state = ytPlayer.getPlayerState();
      if (applyingRemote) {
        lastYtTime = t;
        lastYtWall = now;
        return;
      }
      if (lastYtTime !== null) {
        const elapsed = (now - lastYtWall) / 1000;
        const expected = lastYtTime + (state === 1 ? elapsed : 0);
        if (Math.abs(t - expected) > 1.6) sendControl("seek", t);
      }
      lastYtTime = t;
      lastYtWall = now;
    }, 1000);
  }

  /* -------------------------- host time ticker -------------------------- */
  function startHostTicker() {
    if (tickerStarted) return;
    tickerStarted = true;
    setInterval(() => {
      if (!uid || !isHost) return;
      let t = null;
      let playing = false;
      if (playerType === "html5" && html5) {
        t = html5.currentTime;
        playing = !html5.paused && !html5.ended;
      } else if (
        playerType === "yt" &&
        ytPlayer &&
        ytPlayer.getCurrentTime &&
        playerReady
      ) {
        try {
          t = ytPlayer.getCurrentTime();
          playing = ytPlayer.getPlayerState() === 1;
        } catch (e) {}
      }
      if (typeof t === "number") {
        postJSON("/api/timeupdate", { uid, time: t, playing });
      }
    }, 3000);
  }

  /* ------------------------------- users ------------------------------- */
  function renderUsers(list) {
    users = list || [];
    els.peopleCount.textContent = users.length;
    els.tabPeopleCount.textContent = users.length;
    els.peopleList.innerHTML = "";
    users.forEach((u) => {
      const initials = (u.name || "?").trim().slice(0, 2).toUpperCase();
      const hue = hashHue(u.name || "");
      const div = document.createElement("div");
      div.className = "person";
      div.innerHTML = `
        <div class="avatar" style="background: hsl(${hue} 65% 45%)">${esc(initials)}</div>
        <div class="person-name">${esc(u.name)}</div>
        <div class="person-tags">
          ${u.id === uid ? '<span class="badge you">You</span>' : ""}
          ${u.isHost ? '<span class="badge">👑 Host</span>' : ""}
        </div>`;
      els.peopleList.appendChild(div);
    });
  }

  /* ------------------------------- chat -------------------------------- */
  function renderChat(msg) {
    if (!msg || chatSeen.has(msg.id)) return;
    chatSeen.add(msg.id);
    const mine = msg.uid && msg.uid === uid;
    const div = document.createElement("div");
    div.className = "chat-msg" + (mine ? " mine" : "");
    const when = msg.time
      ? new Date(msg.time * 1000).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        })
      : "";
    div.innerHTML = `<span class="who">${esc(msg.name)}</span><span class="txt">${esc(
      msg.text
    )}</span>${when ? `<span class="when">${when}</span>` : ""}`;
    els.chatMessages.appendChild(div);
    scrollChat();
  }

  function renderSystem(text) {
    const div = document.createElement("div");
    div.className = "chat-system";
    div.textContent = text;
    els.chatMessages.appendChild(div);
    scrollChat();
  }

  function scrollChat() {
    const c = els.chatMessages;
    c.scrollTop = c.scrollHeight;
  }

  /* ----------------------------- reactions ----------------------------- */
  function floatReaction(emoji, name) {
    const el = document.createElement("div");
    el.className = "floating-reaction";
    el.textContent = emoji;
    el.style.left = 8 + Math.random() * 78 + "%";
    el.style.setProperty("--rot", Math.random() * 30 - 15 + "deg");
    el.style.fontSize = 34 + Math.random() * 22 + "px";
    els.reactionLayer.appendChild(el);
    setTimeout(() => el.remove(), 3100);
  }

  /* ------------------------------ source ------------------------------- */
  function parseVideoInput(raw) {
    const input = (raw || "").trim();
    if (!input) return null;
    const patterns = [
      /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/|v\/))([A-Za-z0-9_-]{11})/,
      /youtu\.be\/([A-Za-z0-9_-]{11})/,
    ];
    for (const re of patterns) {
      const m = input.match(re);
      if (m) return { type: "youtube", src: m[1], title: "YouTube • " + m[1] };
    }
    if (/^[A-Za-z0-9_-]{11}$/.test(input)) {
      return { type: "youtube", src: input, title: "YouTube • " + input };
    }
    if (/^https?:\/\//i.test(input)) {
      const base = input.split("/").pop().split("?")[0] || input;
      return { type: "video", src: input, title: decodeURIComponent(base) };
    }
    return null;
  }

  /* ----------------------------- wiring -------------------------------- */
  function initRoom() {
    els.tabBtns.forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });
    els.peopleBtn.addEventListener("click", () => switchTab("people"));

    els.chatForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const text = els.chatInput.value.trim();
      if (!text || !uid) return;
      els.chatInput.value = "";
      postJSON("/api/chat", { uid, text });
    });

    els.reactionsBar.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-emoji]");
      if (!btn || !uid) return;
      postJSON("/api/reaction", { uid, emoji: btn.dataset.emoji });
    });

    els.loadBtn.addEventListener("click", () => {
      if (!canControl()) return;
      const v = parseVideoInput(els.sourceInput.value);
      if (!v) {
        toast("Enter a valid YouTube or video URL");
        return;
      }
      els.sourceInput.value = "";
      postJSON("/api/source", { uid, video: v });
    });
    els.sourceInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") els.loadBtn.click();
    });

    els.fileInput.addEventListener("change", () => {
      const file = els.fileInput.files && els.fileInput.files[0];
      els.fileInput.value = "";
      if (!file || !canControl()) return;
      uploadFile(file);
    });

    els.hostOnlyToggle.addEventListener("change", () => {
      if (!isHost) {
        els.hostOnlyToggle.checked = hostOnly;
        return;
      }
      postJSON("/api/host-only", {
        uid,
        value: els.hostOnlyToggle.checked,
      });
    });

    els.roomCode.addEventListener("click", copyRoomCode);
    els.inviteBtn.addEventListener("click", copyInviteLink);

    window.addEventListener("beforeunload", leave);
  }

  function switchTab(tab) {
    els.tabBtns.forEach((b) =>
      b.classList.toggle("active", b.dataset.tab === tab)
    );
    els.tabChat.classList.toggle("hidden", tab !== "chat");
    els.tabPeople.classList.toggle("hidden", tab !== "people");
  }

  async function copyText(text, okMsg) {
    try {
      await navigator.clipboard.writeText(text);
      toast(okMsg);
      return;
    } catch (e) {}
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      toast(okMsg);
    } catch (e2) {}
    ta.remove();
  }

  function copyRoomCode() {
    const text = roomId || "";
    copyText(text, "Room code copied: " + text);
  }

  function copyInviteLink() {
    if (!roomId) return;
    const link = `${location.origin}${location.pathname}?room=${encodeURIComponent(
      roomId
    )}`;
    copyText(link, "Invite link copied — send it to your friend 📋");
  }

  function uploadFile(file) {
    els.uploadStatus.classList.remove("hidden");
    els.uploadStatus.textContent = `Uploading ${file.name}… 0%`;
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/upload?name=" + encodeURIComponent(file.name));
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) {
        const pct = Math.round((e.loaded / e.total) * 100);
        els.uploadStatus.textContent = `Uploading ${file.name}… ${pct}%`;
      }
    };
    xhr.onload = () => {
      try {
        const res = JSON.parse(xhr.responseText);
        if (res && res.ok) {
          els.uploadStatus.textContent = `Uploaded ${file.name} ✓`;
          postJSON("/api/source", {
            uid,
            video: { type: "video", src: res.url, title: file.name },
          });
          setTimeout(() => els.uploadStatus.classList.add("hidden"), 3000);
        } else {
          els.uploadStatus.textContent = "Upload failed ✗";
        }
      } catch (e) {
        els.uploadStatus.textContent = "Upload failed ✗";
      }
    };
    xhr.onerror = () => {
      els.uploadStatus.textContent = "Upload failed ✗";
    };
    xhr.send(file);
  }

  function leave() {
    if (leaving) return;
    leaving = true;
    if (uid && roomId) {
      const url = `/api/leave?uid=${encodeURIComponent(
        uid
      )}&room=${encodeURIComponent(roomId)}`;
      if (navigator.sendBeacon) navigator.sendBeacon(url);
      else fetch(url, { method: "POST", keepalive: true });
    }
    pollActive = false;
    clearTimeout(pollTimer);
    closeEvents();
  }

  /* ------------------------------- boot -------------------------------- */
  initLanding();
  initRoom();
  startYtWatcher();
  startHostTicker();
})();
