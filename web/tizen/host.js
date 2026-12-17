// Tizen host: the same message contract as the UWP bridge (docs/bridge.md), implemented over the
// TV's own web APIs. Loaded as a classic script BEFORE js/main.js, so `bridge.native` is true and
// the app takes its native code path instead of the plain-browser fallback.
//
// Two differences from the Xbox host, both deliberate:
//   * net.fetch goes to a proxy on the LAN (CORS, and the debrid keys stay off the TV)
//   * the player is <video>, so the proxy remuxes MKV/AC3 into HLS on request
//
// Chromium 76: no ?. / ??, no optional catch binding. Keys: 10009 BACK, 403-406 colour, 13 OK.
(function () {
  'use strict';
  if (window.chrome && window.chrome.webview) return; // a real host is present
  var params = location.search;
  var isTv = /SMART-TV|Tizen/i.test(navigator.userAgent);
  if (!isTv && !/[?&]tizenHost\b/.test(params)) return;

  var PROXY = (params.match(/[?&]proxy=([^&]+)/) || [])[1] || 'http://' + location.hostname + ':8099';

  var listeners = [];
  var video = null;
  var loadId = null;
  var readySent = false;
  var lastTimeSent = 0;

  function emit(message) {
    var event = { data: message };
    setTimeout(function () {
      for (var i = 0; i < listeners.length; i++) listeners[i](event);
    }, 0);
  }

  function answer(requestId, result, error) {
    emit({ type: 'response', requestId: requestId, result: result, error: error || null });
  }

  /* ---------------------------------------------------------------- video */

  function ensureVideo() {
    if (video) return video;
    video = document.createElement('video');
    video.style.cssText = 'position:fixed;left:0;top:0;width:100%;height:100%;z-index:-1;background:#000;object-fit:contain';
    video.playsInline = true;
    video.preload = 'auto';
    document.documentElement.appendChild(video);

    var ev = function (type, payload) {
      emit(Object.assign({ type: type, id: loadId }, payload || {}));
    };

    video.addEventListener('playing', function () {
      ev('player.state', { state: 'playing' });
      if (!readySent) {
        readySent = true;
        ev('player.ready');
        ev('player.video', { width: video.videoWidth, height: video.videoHeight });
        var audio = [];
        for (var i = 0; i < (video.audioTracks ? video.audioTracks.length : 0); i++) {
          audio.push({ id: i, name: video.audioTracks[i].label || 'Track ' + (i + 1), lang: video.audioTracks[i].language, codec: '', selected: video.audioTracks[i].enabled });
        }
        var subs = [];
        for (var j = 0; j < (video.textTracks ? video.textTracks.length : 0); j++) {
          subs.push({ id: j, name: video.textTracks[j].label || 'Track ' + (j + 1), lang: video.textTracks[j].language, codec: '', selected: video.textTracks[j].mode === 'showing' });
        }
        ev('player.tracks', { audio: audio, subtitles: subs, audioId: -1, subtitleId: -1 });
      }
    });
    video.addEventListener('pause', function () { ev('player.state', { state: 'paused' }); });
    video.addEventListener('waiting', function () {
      ev('player.state', { state: 'buffering' });
    });
    video.addEventListener('canplay', function () { ev('player.buffering', { percent: 100 }); });
    video.addEventListener('loadedmetadata', function () {
      ev('player.duration', { duration: video.duration || 0 });
      ev('player.video', { width: video.videoWidth, height: video.videoHeight });
    });
    video.addEventListener('timeupdate', function () {
      var now = Date.now();
      if (now - lastTimeSent < 250) return; // ~4/s, as the app expects
      lastTimeSent = now;
      ev('player.time', { time: video.currentTime, duration: video.duration || 0 });
    });
    video.addEventListener('ended', function () { ev('player.ended', { reason: 'eof' }); });
    video.addEventListener('error', function () {
      ev('player.ended', { reason: 'error', message: video.error ? String(video.error.message || video.error.code) : 'media error' });
    });
    return video;
  }

  function stopVideo() {
    if (!video) return;
    try { video.pause(); } catch (e) {}
    video.removeAttribute('src');
    try { video.load(); } catch (e) {}
  }

  function openStream(msg) {
    var v = ensureVideo();
    loadId = msg.id;
    readySent = false;
    v.style.display = 'block';
    // ask the proxy for a playable URL: it remuxes to HLS when the container/audio needs it
    fetch(PROXY + '/play', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: msg.url, headers: msg.headers || {} })
    }).then(function (r) { return r.json(); }).then(function (info) {
      if (loadId !== msg.id) return;
      if (info.error) { emit({ type: 'player.ended', id: loadId, reason: 'error', message: info.error }); return; }
      v.src = info.playlist;
      if (msg.start) {
        v.addEventListener('loadedmetadata', function once() {
          v.removeEventListener('loadedmetadata', once);
          v.currentTime = msg.start;
        });
      }
      emit({ type: 'player.state', id: loadId, state: 'opening' });
      var p = v.play();
      if (p && p.catch) p.catch(function (e) {
        emit({ type: 'player.ended', id: loadId, reason: 'error', message: 'autoplay: ' + e.message });
      });
    }).catch(function (e) {
      emit({ type: 'player.ended', id: loadId, reason: 'error', message: String(e) });
    });
  }

  /* ---------------------------------------------------------------- input */

  var KEYS = {
    13: 'select', 10009: 'back', 37: 'left', 38: 'up', 39: 'right', 40: 'down',
    403: 'x', 404: 'y', 405: 'menu', 406: 'view', 8: 'lb', 9: 'rb'
  };
  var held = {};

  function onKey(down) {
    return function (e) {
      var action = KEYS[e.keyCode];
      if (!action) return;
      var repeat = false;
      if (down) {
        repeat = !!held[action];
        held[action] = true;
      } else {
        if (!held[action]) return;
        held[action] = false;
      }
      emit({ type: 'input', action: action, repeat: repeat });
      e.preventDefault();
      e.stopPropagation();
    };
  }

  /* ------------------------------------------------------------- messages */

  function handle(message) {
    switch (message.type) {
      case 'app.hello':
        emit({ type: 'app.hello', platform: 'tizen', appVersion: 'tizen-host', vlcVersion: null, webAppUrl: null, bundled: true });
        break;
      case 'app.log':
        console.log('[app]', message.message);
        break;
      case 'app.textInput':
        var text = window.prompt(message.label || 'Enter text', message.value || '');
        setTimeout(function () {
          answer(message.requestId, text === null ? null : { text: text, submitted: true });
        }, 0);
        break;
      case 'app.exit':
        if (window.tizen && window.tizen.application) window.tizen.application.getCurrentApplication().exit();
        else window.close();
        break;
      case 'net.fetch':
        fetch(PROXY + '/fetch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: message.url, method: message.method || 'GET', headers: message.headers || {}, body: message.body || null })
        }).then(function (r) { return r.json(); }).then(function (result) {
          answer(message.requestId, result, result.error || null);
        }).catch(function (e) {
          answer(message.requestId, null, String(e));
        });
        break;
      case 'player.open': openStream(message); break;
      case 'player.stop': stopVideo(); break;
      case 'player.play': if (video) video.play(); break;
      case 'player.pause': if (video) video.pause(); break;
      case 'player.toggle': if (video) { if (video.paused) video.play(); else video.pause(); } break;
      case 'player.seek': if (video) video.currentTime = message.time; break;
      case 'player.rate': if (video) video.playbackRate = message.rate; break;
      case 'player.volume': if (video) video.volume = Math.min(1, message.volume / 100); break;
      case 'player.mute': if (video) video.muted = !!message.muted; break;
      case 'player.aspect':
        if (video) video.style.objectFit = message.mode === 'fill' ? 'cover' : message.mode === 'stretch' ? 'fill' : 'contain';
        break;
      case 'player.audioTrack':
        if (video && video.audioTracks) {
          for (var i = 0; i < video.audioTracks.length; i++) video.audioTracks[i].enabled = i === message.trackId;
        }
        break;
      case 'player.subtitleTrack':
        if (video && video.textTracks) {
          for (var j = 0; j < video.textTracks.length; j++) video.textTracks[j].mode = j === message.trackId ? 'showing' : 'disabled';
        }
        break;
      default: break;
    }
  }

  window.chrome = window.chrome || {};
  window.chrome.webview = {
    postMessage: function (message) { handle(message); },
    addEventListener: function (type, fn) { if (type === 'message') listeners.push(fn); },
    removeEventListener: function (type, fn) {
      var i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    }
  };

  document.addEventListener('keydown', onKey(true), true);
  document.addEventListener('keyup', onKey(false), true);
  console.log('[tizen-host] ready, proxy', PROXY);
})();
