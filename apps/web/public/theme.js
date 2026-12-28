// Applies the saved light or dark choice before first paint, so the page never flashes the other one.
// src/theme.ts owns the choice once the app is running; keep the storage key and the rule the same in both.
(function () {
  try {
    var choice = localStorage.getItem('briand:theme');
    var dark = choice === 'dark' || (choice !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    var theme = dark ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.style.colorScheme = theme;
    var metas = document.querySelectorAll('meta[name="theme-color"]');
    var themeColor = dark ? '#121322' : '#fdfbf6';
    for (var i = 0; i < metas.length; i++) metas[i].setAttribute('content', themeColor);
    var scheme = document.querySelector('meta[name="color-scheme"]');
    if (scheme) scheme.setAttribute('content', theme);
  } catch (error) { /* Storage can be blocked; the app applies the device's theme when it starts. */ }
})();
