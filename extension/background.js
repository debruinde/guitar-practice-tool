"use strict";
/*
 * Minimal service worker. Auto-deletion was removed in favor of an explicit
 * confirm-on-close popup (handled in content.js) plus the app's "Stored files"
 * list. We keep a no-op message listener so content.js's sendMessage calls
 * don't error; nothing is deleted automatically here.
 */
chrome.runtime.onMessage.addListener(() => { /* no-op */ });
