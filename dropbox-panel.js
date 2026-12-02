// Hidden Dropbox panel: Right Ctrl + Right Shift + L. The only UI besides the loading throbber.
(function (root) {
  "use strict";

  var CSS =
    "#omw-dbx{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:100000;" +
    "width:min(420px,calc(100vw - 32px));box-sizing:border-box;padding:16px;display:flex;flex-direction:column;gap:10px;" +
    "background:#000;color:#bbb;border:1px solid #333;font:14px/1.4 monospace}" +
    "#omw-dbx[hidden]{display:none}" +
    "#omw-dbx h1{font:inherit;color:#ddd;margin:0}" +
    "#omw-dbx p{margin:0}" +
    "#omw-dbx button,#omw-dbx input{font:inherit;color:#ddd;background:#111;border:1px solid #444;padding:6px 8px}" +
    "#omw-dbx button:hover:not(:disabled){border-color:#888}" +
    "#omw-dbx button:focus-visible,#omw-dbx input:focus-visible{outline:1px solid #bbb;outline-offset:1px}" +
    "#omw-dbx .row{display:flex;gap:8px;flex-wrap:wrap}" +
    "#omw-dbx .row>input{flex:1 1 160px;min-width:0}" +
    "#omw-dbx .err{color:#e88}" +
    "#omw-dbx .hint{color:#777}" +
    "#omw-dbx a{color:#ddd}" +
    "#omw-dbx-toast{position:fixed;right:16px;bottom:16px;z-index:100000;max-width:calc(100vw - 32px);" +
    "padding:8px 12px;background:#000c;color:#bbb;border:1px solid #333;font:13px/1.4 monospace;" +
    "pointer-events:none;transition:opacity .6s}" +
    "#omw-dbx-toast.fade{opacity:0}";

  function el(tag, attrs, kids) {
    var e = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === "text") e.textContent = attrs[k];
      else if (k === "on") Object.keys(attrs.on).forEach(function (ev) { e.addEventListener(ev, attrs.on[ev]); });
      else e.setAttribute(k, attrs[k]);
    });
    (kids || []).forEach(function (c) { e.appendChild(c); });
    return e;
  }

  function statusText(s) {
    if (s.state === "syncing") return "Syncing…";
    if (s.state === "backoff") return "Waiting " + (s.detail || "?") + "s (Dropbox rate limit)";
    if (s.state === "error") return "Error: " + s.detail;
    return "Idle";
  }

  function mountDropboxPanel(sync, opts) {
    var canvas = opts && opts.canvas;
    var Core = root.DbxCore;
    var style = el("style", { text: CSS });
    var panel = el("div", { id: "omw-dbx", role: "dialog", "aria-label": "Dropbox save sync", hidden: "" });
    var toast = el("div", { id: "omw-dbx-toast", role: "status", hidden: "" });
    document.head.appendChild(style);
    document.body.appendChild(panel);
    document.body.appendChild(toast);

    var isOpenFlag = false,
      error = "",
      fallbackUrl = null,
      held = new Set(),
      toastTimer = null,
      fadeTimer = null;

    function render() {
      var keepInput = panel.querySelector("input");
      var typed = keepInput ? keepInput.value : "";
      panel.textContent = "";
      panel.appendChild(el("h1", { text: "Dropbox save sync" }));
      var s = sync.status();
      if (s.state === "unconfigured") {
        panel.appendChild(el("p", { text: "Dropbox sync is not configured." }));
      } else if (s.state === "signed-out") {
        var input = el("input", { type: "text", placeholder: "Paste the code from Dropbox", autocomplete: "off", spellcheck: "false" });
        input.value = typed;
        panel.appendChild(el("p", { class: "hint", text: "Saves sync to an app folder in your own Dropbox." }));
        panel.appendChild(el("div", { class: "row" }, [el("button", { type: "button", text: "Connect Dropbox", on: { click: connect } })]));
        if (fallbackUrl)
          panel.appendChild(el("p", {}, [el("a", { href: fallbackUrl, target: "_blank", rel: "noopener", text: "Open the Dropbox sign-in page" })]));
        panel.appendChild(
          el("div", { class: "row" }, [
            input,
            el("button", { type: "button", text: "Submit", on: { click: function () { submit(input.value); } } }),
          ]),
        );
        input.addEventListener("keydown", function (e) {
          if (e.key === "Enter") submit(input.value);
        });
        if (error) panel.appendChild(el("p", { class: "err", role: "alert", text: error }));
      } else {
        panel.appendChild(el("p", { text: statusText(s) }));
        panel.appendChild(
          el("p", { text: "Last sync: " + (s.lastSync ? new Date(s.lastSync).toLocaleTimeString() : "never") }),
        );
        var busy = s.state === "syncing" || s.state === "backoff";
        var now = el("button", { type: "button", text: "Sync now", on: { click: function () { sync.syncNow().then(render, render); render(); } } });
        if (busy) now.disabled = true;
        panel.appendChild(
          el("div", { class: "row" }, [
            now,
            el("button", { type: "button", text: "Sign out", on: { click: function () { sync.signOut().then(render, render); } } }),
          ]),
        );
      }
      panel.appendChild(el("p", { class: "hint", text: "Esc or RCtrl+RShift+L to close." }));
    }

    function connect() {
      error = "";
      sync.beginConnect().then(function (url) {
        var w = null;
        try {
          w = window.open(url, "_blank");
        } catch (e) {}
        fallbackUrl = w ? null : url; // popup blocked: offer a plain link instead
        render();
        var input = panel.querySelector("input");
        if (input) input.focus();
      });
    }

    function submit(code) {
      error = "";
      sync.finishConnect(code).then(
        function () {
          fallbackUrl = null;
          render();
          var b = panel.querySelector("button");
          if (b) b.focus();
          // First sync right away. The engine reads the saves list at startup, so anything it
          // brought down only shows after a reload.
          sync.syncNow().then(function (r) {
            if (r && r.downloaded) arrived(r.downloaded);
            render();
          }, render);
        },
        function () {
          error = "That code didn't work. Try connecting again.";
          render();
        },
      );
    }

    function open() {
      if (isOpenFlag) return;
      isOpenFlag = true;
      try {
        if (document.exitPointerLock) document.exitPointerLock();
      } catch (e) {}
      render();
      panel.hidden = false;
      var first = panel.querySelector("button, input");
      if (first) first.focus();
    }
    function close() {
      if (!isOpenFlag) return;
      isOpenFlag = false;
      panel.hidden = true;
      if (canvas) canvas.focus();
    }
    function toggle() {
      isOpenFlag ? close() : open();
    }

    // One capture listener on window, registered before the engine's: it sees every key first.
    function onKey(e) {
      if (e.type === "keydown") held.add(e.code);
      if (e.type === "keyup") held.delete(e.code);
      if (e.type === "keydown" && Core.shortcutMatch(held, e.code)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        toggle();
        return;
      }
      if (e.type === "keyup" && e.code === "KeyL" && held.has("ControlRight") && held.has("ShiftRight")) {
        e.stopImmediatePropagation();
        return;
      }
      if (!isOpenFlag || !panel.contains(e.target)) return;
      // Typing in the panel: keep the default action (text entry) but hide it from the engine
      // and the page's canvas-focus guard.
      e.stopImmediatePropagation();
      if (e.type === "keydown" && e.key === "Escape") {
        e.preventDefault();
        close();
      }
    }
    ["keydown", "keyup", "keypress"].forEach(function (t) {
      window.addEventListener(t, onKey, true);
    });
    window.addEventListener("blur", function () {
      held.clear();
    });

    function showToast(text) {
      clearTimeout(toastTimer);
      clearTimeout(fadeTimer);
      toast.textContent = text;
      toast.classList.remove("fade");
      toast.hidden = false;
      toastTimer = setTimeout(function () {
        toast.classList.add("fade");
        fadeTimer = setTimeout(function () {
          toast.hidden = true;
        }, 600);
      }, 6000);
    }

    function arrived(n) {
      showToast(n + (n === 1 ? " save" : " saves") + " arrived from Dropbox — reload to see them");
    }

    window.addEventListener("omw-dbx", function (ev) {
      var d = ev.detail || {};
      if (d.type === "arrived") arrived(d.count);
      if (d.type === "disconnected") showToast("Dropbox disconnected — press RCtrl+RShift+L to reconnect");
      // Re-render on status changes, except mid-typing (a re-render would steal input focus).
      var a = document.activeElement;
      var typing = a && a.tagName === "INPUT" && panel.contains(a);
      if (isOpenFlag && !typing) render();
    });

    return {
      open: open,
      close: close,
      toggle: toggle,
      isOpen: function () {
        return isOpenFlag;
      },
    };
  }

  root.mountDropboxPanel = mountDropboxPanel;
})(typeof self !== "undefined" ? self : this);
