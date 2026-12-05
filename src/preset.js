/* Default configuration.
 * This project intentionally ships with no built-in block words.
 * Users add their own keywords/regex rules from the in-page panel. */
(function () {
  'use strict';

  window.__BB_PRESET_CONFIG__ = {
    version: 1,
    rules: [],
    whitelist: [],
    settings: {
      enabled: true,
      cards: true,
      uploader: true,
      danmaku: true,
      comments: true,
      liveCards: true,
      ads: true,
      action: 'hide',
      showBadge: true,
      debug: false
    }
  };
})();
