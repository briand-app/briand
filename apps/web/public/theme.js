// Applies the saved light or dark choice before first paint, so the page never flashes the other one.
// src/theme.ts owns the choice once the app is running; keep the storage key and the rule the same in both.
(function () {
  try {
    var choice = localStorage.getItem('briand:theme');
    var dark = choice === 'dark' || (choice !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', dark ? '#121322' : '#fbf8f2');
  } catch (error) { /* Storage can be blocked; the app applies the device's theme when it starts. */ }
})();
