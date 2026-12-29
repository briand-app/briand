// Applies the saved light or dark choice before first paint, so the page never flashes the other one.
// src/theme.ts owns the choice once the app is running; keep the storage key and the rule the same in both.
(function () {
  try {
    var choice = localStorage.getItem('briand:theme');
    var explicit = choice === 'light' || choice === 'dark';
    var dark = choice === 'dark' || (choice !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    var theme = dark ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.style.colorScheme = theme;
    var metas = document.querySelectorAll('meta[name="theme-color"]');
    var themeColor = dark ? '#121322' : '#fdfbf6';
    for (var i = 0; i < metas.length; i++) {
      var media = metas[i].getAttribute ? metas[i].getAttribute('media') || '' : '';
      var color = explicit
        ? themeColor
        : media.indexOf('dark') !== -1
          ? '#121322'
          : media.indexOf('light') !== -1
            ? '#fdfbf6'
            : themeColor;
      metas[i].setAttribute('content', color);
    }
    var scheme = document.querySelector('meta[name="color-scheme"]');
    if (scheme) scheme.setAttribute('content', explicit ? theme : 'light dark');
  } catch (error) { /* Storage can be blocked; the app applies the device's theme when it starts. */ }
})();
