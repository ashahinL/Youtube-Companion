/** Applies the saved Shorts preference as early as Chrome loads the page. */
(function () {
  'use strict';

  let receivedChange = false;

  function applySetting(settings) {
    document.documentElement.toggleAttribute(
      'data-ytc-hide-home-shorts',
      settings?.youtube?.hideHomeShorts === true,
    );
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    receivedChange = true;
    applySetting(changes.settings.newValue);
  });

  chrome.storage.local.get('settings').then(({ settings }) => {
    if (!receivedChange) applySetting(settings);
  });
})();
